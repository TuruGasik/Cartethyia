import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { DrizzleProviderCatalogStore } from "../../src/console/providers/catalog/store";
import { createModelCatalogOperations } from "../../src/console/providers/catalog/model-operations";
import { TelemetryBatchBuffer } from "../../src/observability/telemetry-buffer";
import { discoverySummaries } from "../../src/console/providers/catalog/discovery-summary";
import { applySqliteMigrations, buildSqliteHandle, createSqliteDatabase } from "../../src/persistence/db-sqlite";
import { fullSchema, type CartethyiaDatabase } from "../../src/persistence/db-handle";
import { modelCombos, modelDiscoveryStates, models, providerAccounts, providers, tenants } from "../../src/persistence/schema";
import { BUILTIN_DEFAULT_ENDPOINTS } from "../../src/protocol/wire-endpoint";
import { createDefaultProviderRegistry } from "../../src/providers/default-registry";
import { planReconciliation } from "../../src/providers/discovery/catalog-reconciliation";
import { ProviderProbingService } from "../../src/providers/discovery/probing-service";
import { COMMANDCODE_MODELS } from "../../src/providers/integrations/commandcode/commandcode";
import { encryptCredential } from "../../src/security/crypto";
import { createRunId, dbDescribe, withRollback } from "../helpers/database";

const providerId = "commandcode";
const model = COMMANDCODE_MODELS[0]!;

test("mass drop requires matching snapshots, persists through retirement and recovers", () => {
  const existing = ["one", "two", "three"].map(modelId => ({ modelId, serviceKind: "llm", source: "builtin" }));
  const start = Date.UTC(2026, 9, 1);
  let rows: (typeof modelDiscoveryStates.$inferSelect)[] = [];
  function observe(ids: string[], days = 0) {
    const plan = planReconciliation(providerId, "account", ids.map(modelId => ({ ...model, modelId })),
      existing, rows, new Date(start + days * 86_400_000));
    if (plan) rows = plan.states;
    return rows.find(row => row.modelId === "three");
  }
  expect(observe(["one", "two", "three"])?.status).toBe("active");
  expect(observe(["one"])?.consecutiveMisses).toBe(1);
  expect(observe(["two"])?.consecutiveMisses).toBe(1);
  expect(observe([])?.consecutiveMisses).toBe(1);
  expect(observe(["two"])?.status).toBe("missing");
  expect(observe(["two"])?.status).toBe("suspended");
  expect(observe(["two"], 7)?.status).toBe("retired");
  expect(observe(["three"], 8)).toMatchObject({ status: "active", consecutiveMisses: 0, firstMissingAt: null });
});

async function exercise(db: CartethyiaDatabase, id: string) {
  const tenantId = randomUUID();
  const other = randomUUID();
  const accountId = randomUUID();
  const sibling = randomUUID();
  await db.insert(tenants).values([{ id: tenantId, name: "first", status: "active" }, { id: other, name: "other", status: "active" }]);
  await db.insert(providers).values({ id, baseUrl: "https://example.test/provider/v1" });
  await db.insert(providerAccounts).values([accountId, sibling].map((key, index) => ({
    id: key, providerId: id, tenantId: index ? other : tenantId, label: "test",
    credentialKind: "api_key" as const, credentialCiphertext: encryptCredential(key),
  })));
  await db.insert(modelCombos).values({ tenantId, name: "pool", members: [id + "/old", "alternative/chat"] });
  await db.insert(models).values(["old", "manual", model.modelId].map((modelId, i) => ({
    providerId: id, modelId, endpointPath: model.endpointPath, wireFamily: "chat" as const,
    source: ["discovered", "manual", "builtin"][i]!, enabled: i === 0,
  })));
  let invalidations = 0;
  let listings = 0;
  let ids = [model.modelId, "manual", "new"];
  let limit = 12345;
  let partial = false;
  let metadataDown = false;
  const registry = createDefaultProviderRegistry();
  // PostgreSQL uses a unique fixture provider for isolation.
  const resolver = registry.resolveModelDiscovery.bind(registry);
  registry.resolveModelDiscovery = () => resolver(providerId);
  const service = new ProviderProbingService({
    db, providerRegistry: registry, bundledModelCatalog: new Map([[id, [model]]]),
    defaultEndpoints: BUILTIN_DEFAULT_ENDPOINTS, telemetryBuffer: undefined,
    snapshotInvalidator: { invalidate() { invalidations++; } },
    outboundFetchFor: () => async (url, init) => {
      if (!String(url).includes("?view=client")) {
        listings++;
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + accountId);
      }
      if (metadataDown && String(url).includes("?view=client")) return new Response(null, { status: 503 });
      return Response.json({ has_more: partial, data: ids.map(id => ({ id, context_length: limit, supported_endpoints: ["/responses"] })) });
    },
  });
  const sync = () => service.reconcileModels(tenantId, id, accountId);
  await service.reconcileModels(tenantId, id, sibling);
  await db.update(providers).set({ enabled: false }).where(eq(providers.id, id));
  await sync();
  expect(listings).toBe(0);
  await db.update(providers).set({ enabled: true }).where(eq(providers.id, id));
  await sync();
  ids = [];
  await expect(sync()).rejects.toThrow("no usable models");
  partial = true;
  ids = ["new"];
  await expect(sync()).rejects.toThrow("no usable models");
  partial = false;
  expect(invalidations).toBe(1);
  const states = () => db.select().from(modelDiscoveryStates).where(eq(modelDiscoveryStates.accountId, accountId));
  expect((await states()).find(row => row.modelId === "old")?.consecutiveMisses).toBe(1);
  ids = [model.modelId, "new"];
  limit++;
  await sync();
  await sync();
  const summary = await discoverySummaries(db, tenantId, id);
  expect(summary.get("old")).toMatchObject({ suspended: 1, affectedCombos: ["pool"] });
  expect(summary.get("new")).toMatchObject({ active: 1, metadataChanged: true });
  expect((await discoverySummaries(db, other, id)).size).toBe(0);
  expect(summary.has("manual")).toBe(false);
  const buffer = new TelemetryBatchBuffer(db);
  try {
    const store = new DrizzleProviderCatalogStore(db, {
      telemetryBuffer: buffer, bundledModelCatalog: { modelsByProvider: new Map() },
      providerRegistry: registry, outboundFetchFor: () => { throw new Error("unexpected network"); },
      snapshotInvalidator: { invalidate() {} },
    });
    const access = { id: "operator", tenantId, admissionIdentity: "operator", scopes: ["models:read"] } as const;
    const api = createModelCatalogOperations({ store, providerRegistry: registry, accessResolver: () => access });
    const limited = await api.listModels(access, id);
    expect(limited.every(entry => !entry.discovery)).toBe(true);
    const dashboard = await api.listModels({ ...access, scopes: ["models:read", "dashboard:read"] }, id);
    expect(dashboard.find(entry => entry.modelId === "old")?.discovery).toEqual(summary.get("old"));
  } finally {
    await buffer.stop();
  }
  const catalog = await db.select().from(models).where(eq(models.providerId, id));
  expect(catalog.find(row => row.modelId === "manual")).toMatchObject({ source: "manual", enabled: false });
  expect(catalog.find(row => row.modelId === "new")).toMatchObject({ source: "discovered", contextLimit: limit });
  const builtin = catalog.find(row => row.modelId === model.modelId);
  expect(builtin).toMatchObject({ enabled: false, source: "builtin" });
  if (id === providerId) expect(builtin).toMatchObject({ contextLimit: limit, wireFamily: "responses" });
  ids.push("old");
  metadataDown = true;
  limit++;
  await sync();
  expect(invalidations).toBe(4);
  expect((await db.select().from(models).where(eq(models.providerId, id)))
    .find(row => row.modelId === "new")?.contextLimit).toBe(limit - 1);
  expect((await states()).find(row => row.modelId === "old")).toMatchObject({ status: "active", consecutiveMisses: 0 });
}

test("CommandCode reconciliation through the registry preserves operator choices and tenant boundaries", async () => {
  const sqlite = createSqliteDatabase(":memory:");
  try {
    await applySqliteMigrations(sqlite);
    await exercise(buildSqliteHandle(sqlite).db, providerId);
  } finally {
    sqlite.close();
  }
});

dbDescribe("catalog reconciliation on PostgreSQL", () => {
  test("applies one account listing per transaction", () => withRollback(client =>
    exercise(drizzle(client, { schema: fullSchema }), createRunId("reconcile"))));
});
