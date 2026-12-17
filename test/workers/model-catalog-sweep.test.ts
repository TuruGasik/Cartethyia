import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { createProbeOutboundResolver } from "../../src/console/providers/catalog/probe-binding";
import { NetworkPoolSelector } from "../../src/network/pool/selector";
import { fullSchema, type CartethyiaDatabase } from "../../src/persistence/db-handle";
import { applySqliteMigrations, buildSqliteHandle, createSqliteDatabase } from "../../src/persistence/db-sqlite";
import {
  modelDiscoveryStates, networkPools, providerAccounts, providerRoutingSettings, providers, tenants,
} from "../../src/persistence/schema";
import { BUILTIN_DEFAULT_ENDPOINTS } from "../../src/protocol/wire-endpoint";
import { createDefaultProviderRegistry } from "../../src/providers/default-registry";
import { ProviderProbingService } from "../../src/providers/discovery/probing-service";
import { encryptCredential } from "../../src/security/crypto";
import { createModelCatalogSyncTask } from "../../src/workers/model-catalog-sweep";
import { ScheduledTaskRegistry } from "../../src/workers/scheduler";
import { createRunId, dbDescribe, withRollback } from "../helpers/database";

async function withLite(run: (db: CartethyiaDatabase) => Promise<void>) {
  const sqlite = createSqliteDatabase(":memory:");
  try {
    await applySqliteMigrations(sqlite);
    await run(buildSqliteHandle(sqlite).db);
  } finally {
    sqlite.close();
  }
}

describe("scheduled model catalog sync", () => {
  test("only active, configured accounts with live listings reach discovery", () => withLite(async db => {
    const tenantId = randomUUID();
    const suspended = randomUUID();
    await db.insert(tenants).values([
      { id: tenantId, name: "test", status: "active" },
      { id: suspended, name: "suspended", status: "suspended" },
    ]);
    await db.insert(providers).values([
      { id: "commandcode" }, { id: "grok" }, { id: "deepseek", enabled: false },
      { id: "opencode", requiresAccount: false }, { id: "inferhub" }, { id: "zcode-start" },
      { id: "cline" }, { id: "openai" },
    ]);
    const active = {
      tenantId, providerId: "commandcode", label: "test", credentialKind: "api_key",
      credentialCiphertext: encryptCredential("fixture"),
    } as const;
    const one = randomUUID();
    const two = randomUUID();
    const shared = randomUUID();
    await db.insert(providerAccounts).values([
      { ...active, id: one },
      { ...active, id: two, cooldownUntil: new Date(0) },
      { ...active, id: shared, providerId: "grok", tenantId: null },
      { ...active, tenantId: suspended },
      { ...active, providerId: "deepseek" },
      { ...active, providerId: "inferhub" }, // May silently return a static fallback.
      { ...active, providerId: "zcode-start" }, // No resolver.
      { ...active, providerId: "cline" }, // Recommendations only.
      { ...active, status: "disabled" },
      { ...active, status: "cooldown" },
      { ...active, cooldownUntil: new Date(Date.now() + 60_000) },
      { ...active, lastErrorCategory: "auth_invalidated" },
      { ...active, credentialCiphertext: null },
      { ...active, credentialKind: "none", credentialCiphertext: null },
    ]);
    const calls: string[] = [];
    const task = createModelCatalogSyncTask({
      db,
      registry: createDefaultProviderRegistry(),
      reconcile: async (owner, providerId, accountId) => {
        calls.push([owner ?? "global", providerId, accountId].join("/"));
        if (calls.length === 1) throw new Error("local failure");
      },
    });
    expect(task).toMatchObject({ shared: true, deferWhenBusy: true, intervalMs: 2 * 60 * 60_000 });
    const disabled = new ScheduledTaskRegistry([task.name]);
    disabled.register(task);
    expect(await disabled.runNow(task.name)).toBe(false);
    expect(calls).toEqual([]);
    const tasks = new ScheduledTaskRegistry();
    tasks.register(task);
    expect(await tasks.runNow(task.name)).toBe(true);
    expect(calls.sort()).toEqual([
      tenantId + "/commandcode/" + one, tenantId + "/commandcode/" + two, "global/grok/" + shared,
    ].sort());
  }));

  test("the account read rejects a stale target without borrowing its active sibling", () => withLite(async db => {
    const tenantId = randomUUID();
    const accountId = randomUUID();
    const providerId = "commandcode";
    const registry = createDefaultProviderRegistry();
    await db.insert(tenants).values({ id: tenantId, name: "test", status: "active" });
    await db.insert(providers).values({ id: providerId });
    const row = {
      tenantId, providerId, label: "test", credentialKind: "api_key",
      credentialCiphertext: encryptCredential("fixture"),
    } as const;
    await db.insert(providerAccounts).values([{ ...row, id: accountId }, row]);
    let outbound = 0;
    const service = new ProviderProbingService({
      db, bundledModelCatalog: new Map(), providerRegistry: registry,
      defaultEndpoints: BUILTIN_DEFAULT_ENDPOINTS, telemetryBuffer: undefined,
      snapshotInvalidator: { invalidate() {} },
      outboundFetchFor: () => { outbound += 1; throw new Error("unexpected egress"); },
    });
    let selected = false;
    await createModelCatalogSyncTask({
      db, registry,
      reconcile: async (owner, provider, id) => {
        if (id !== accountId) return;
        selected = true;
        await db.update(providerAccounts).set({ status: "disabled" }).where(eq(providerAccounts.id, id));
        await service.reconcileModels(owner, provider, id);
      },
    }).run();
    expect(selected).toBe(true);
    expect(outbound).toBe(0);
    expect(await db.select().from(modelDiscoveryStates)).toEqual([]);
  }));

  test("a bounded pass resumes past the previous batch", () => withLite(async db => {
    const providerId = "commandcode";
    await db.insert(providers).values({ id: providerId });
    await db.insert(providerAccounts).values(Array.from({ length: 41 }, (_, i) => ({
      providerId, label: String(i), credentialKind: "api_key" as const, credentialCiphertext: encryptCredential("fixture"),
    })));
    const seen = new Set<string>();
    const task = createModelCatalogSyncTask({
      db, registry: createDefaultProviderRegistry(),
      reconcile: async (_tenant, _provider, accountId) => { seen.add(accountId); },
    });
    await task.run();
    expect(seen.size).toBe(40);
    await task.run();
    expect(seen.size).toBe(41);
  }));

  test("uses tenant egress, releases its slot and honors a fresh snapshot on a second worker", () => withLite(async db => {
    const tenantId = randomUUID();
    const poolId = randomUUID();
    const accountId = randomUUID();
    const providerId = "commandcode";
    const registry = createDefaultProviderRegistry();
    const poolSelector = new NetworkPoolSelector();
    await db.insert(tenants).values({ id: tenantId, name: "test", status: "active" });
    await db.insert(providers).values({ id: providerId });
    await db.insert(providerRoutingSettings).values({ tenantId, providerId, enabled: false, skipProxy: false });
    await db.insert(networkPools).values({ id: poolId, tenantId, kind: "http", endpointConfig: {} });
    await db.insert(providerAccounts).values({
      id: accountId, providerId, tenantId, label: "test", credentialKind: "api_key",
      credentialCiphertext: encryptCredential("fixture"),
    });
    const calls: string[] = [];
    const service = new ProviderProbingService({
      db, bundledModelCatalog: new Map(), providerRegistry: registry,
      defaultEndpoints: BUILTIN_DEFAULT_ENDPOINTS, telemetryBuffer: undefined,
      snapshotInvalidator: { invalidate() {} },
      outboundFetchFor: createProbeOutboundResolver({
        db, poolSelector,
        networkBindingFactory: {
          fetch: (pool, tenant) => async (input) => {
            calls.push([pool, tenant, new URL(String(input)).search].join("/"));
            return Response.json({ data: [{ id: "live-model" }] });
          },
          http2Bidi: () => async () => { throw new Error("unexpected bidi"); },
        },
      }),
    });
    const deps = { db, registry, reconcile: service.reconcileModels.bind(service) };
    await createModelCatalogSyncTask(deps).run();
    await createModelCatalogSyncTask(deps).run();
    expect(calls.sort()).toEqual([poolId + "/" + tenantId + "/", poolId + "/" + tenantId + "/?view=client"]);
    expect(poolSelector.getInflight(poolId)).toBe(0);
    expect(await db.select().from(modelDiscoveryStates)).toMatchObject([
      { providerId, accountId, modelId: "live-model", status: "active" },
    ]);
  }));
});

dbDescribe("scheduled model catalog sync on PostgreSQL", () => {
  test("BYOK requires an active owning tenant, an explicit account and a registered host", async () => {
    await withRollback(async client => {
      const db = drizzle(client, { schema: fullSchema });
      const owner = randomUUID();
      const other = randomUUID();
      const account = randomUUID();
      const providerId = createRunId("catalog-byok");
      await db.insert(tenants).values([
        { id: owner, name: "owner", status: "active" },
        { id: other, name: "other", status: "active" },
      ]);
      await db.insert(providers).values({
        id: providerId, tenantId: owner, baseUrl: "https://example.test/v1", requiresAccount: false,
      });
      const row = { providerId, label: "test", credentialKind: "none" } as const;
      await db.insert(providerAccounts).values([
        { ...row, tenantId: owner, id: account },
        { ...row, tenantId: other },
        { ...row, tenantId: null },
      ]);
      const seen: string[] = [];
      let hostname = "elsewhere.test";
      const task = createModelCatalogSyncTask({
        db,
        registry: {
          hasModelDiscovery: () => false,
          upstreamHostFor: id => id === providerId ? { hostname, port: 443 } : undefined,
        },
        reconcile: async (_tenant, _provider, accountId) => { seen.push(accountId); },
      });
      await task.run();
      expect(seen).toEqual([]);
      hostname = "example.test";
      await task.run();
      expect(seen).toEqual([account]);
    });
  });
});
