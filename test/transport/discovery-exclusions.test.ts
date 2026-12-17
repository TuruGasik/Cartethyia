import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { PublicModelCatalogStore, invalidatePublicModelCache } from "../../src/console/providers/catalog/public-model-store";
import { applySqliteMigrations, buildSqliteHandle, createSqliteDatabase } from "../../src/persistence/db-sqlite";
import {
  modelAliases, modelCombos, modelDiscoveryStates, models, providerAccounts, providers, tenants,
} from "../../src/persistence/schema";
import { createDatabaseSnapshotBuilder } from "../../src/transport/routing/route-catalog-repository";
import { InMemoryRouteSnapshotService } from "../../src/transport/routing/route-model";
import { RoutingEngine } from "../../src/transport/routing/routing-engine";

const sqlite = createSqliteDatabase(":memory:");
await applySqliteMigrations(sqlite);
const { db } = buildSqliteHandle(sqlite);
const providerId = "commandcode";
const tenantId = "discovery-first";
const secondTenant = "discovery-second";
const auth = { api_key_id: "discovery-key", tenant_id: tenantId };
const snapshots = new InMemoryRouteSnapshotService(createDatabaseSnapshotBuilder(db));
const engine = new RoutingEngine();
const store = new PublicModelCatalogStore(db);

beforeAll(async () => {
  invalidatePublicModelCache();
  await db.insert(tenants).values([tenantId, secondTenant].map((id) => ({ id, name: id, status: "active" as const })));
  await db.insert(providers).values({ id: providerId, enabled: true });
  for (const id of ["one", "two", "other-tenant"]) {
    await db.insert(providerAccounts).values({
      id, providerId, label: id, tenantId: id === "other-tenant" ? secondTenant : tenantId,
      credentialKind: "api_key", status: "active",
    });
  }
  await db.insert(providerAccounts).values({
    id: "inactive", providerId, label: "inactive", tenantId, credentialKind: "api_key", status: "disabled",
  });
  for (const modelId of ["gone", "family/old", "partial", "backup", "manual"]) {
    await db.insert(models).values({
      providerId, modelId, endpointPath: "/alpha/generate", wireFamily: "chat",
      contextLimit: modelId === "backup" ? 8192 : 4096,
      source: modelId === "manual" ? "manual" : "discovered",
    });
  }
  for (const accountId of ["one", "two"]) {
    for (const modelId of ["gone", "family/old", "manual", "partial", "removed-row"]) {
      await db.insert(modelDiscoveryStates).values({
        providerId, accountId, modelId,
        status: modelId === "partial" && accountId === "two" ? "missing"
          : modelId === "gone" ? "suspended" : "retired",
      });
    }
  }
  await db.insert(modelCombos).values([
    { tenantId, name: "mixed", members: ["commandcode/gone", "commandcode/backup"] },
    { tenantId, name: "dead", members: ["commandcode/gone", "commandcode/family/old"] },
  ]);
  await db.insert(modelAliases).values([
    { tenantId, alias: "stable", targetModel: "mixed" },
    { tenantId, alias: "stale", targetModel: "commandcode/gone" },
    { tenantId, alias: "old", targetModel: "gone" },
  ]);
  await db.insert(providers).values({ id: "public", requiresAccount: false, enabled: true });
  await db.insert(providerAccounts).values({
    id: "shared", providerId: "public", label: "shared", tenantId: null, credentialKind: "none", status: "active",
  });
  for (const modelId of ["gone", "visible"]) {
    await db.insert(models).values({
      providerId: "public", modelId, wireFamily: "chat", endpointPath: "/chat", source: "builtin",
    });
  }
  await db.insert(modelDiscoveryStates).values({
    providerId: "public", accountId: "shared", modelId: "gone", status: "suspended",
  });
});

afterAll(() => {
  snapshots.stop();
  snapshots.unsubscribe();
  invalidatePublicModelCache();
  sqlite.close();
});

describe("discovery exclusions", () => {
  test("qualified passthrough cannot revive a suspended or retired model, even after row deletion", async () => {
    const snapshot = await snapshots.getSnapshot();
    for (const id of ["commandcode/gone", "gone", "commandcode/family/old", "commandcode/removed-row", "stale", "old", "dead"]) {
      await expect(engine.plan(id, snapshot, tenantId)).rejects.toMatchObject({ code: "model_not_found" });
    }
    const unknown = await engine.plan("commandcode/new", snapshot, tenantId);
    expect(unknown.candidates[0]?.model_id).toBe("new");
  });

  test("healthy alternatives, first misses, tenant isolation and manual overrides survive", async () => {
    const snapshot = await snapshots.getSnapshot();
    const partial = await engine.plan("commandcode/partial", snapshot, tenantId);
    expect(partial.candidates.map((c) => c.provider_account_id)).toEqual(["two"]);
    const fallback = await engine.plan("stable", snapshot, tenantId);
    expect(fallback.candidates.map((c) => c.model_id)).toEqual(["backup", "backup"]);
    const manual = await engine.plan("commandcode/manual", snapshot, tenantId);
    expect(manual.candidates).toHaveLength(2);
    const other = await engine.plan("commandcode/gone", snapshot, secondTenant);
    expect(other.candidates.map((c) => c.provider_account_id)).toEqual(["other-tenant"]);
  });

  test("public list and detail hide blocked IDs and stale aliases while reporting the surviving combo member", async () => {
    const listed = await store.listPublicModels(tenantId, auth);
    expect(listed.map((entry) => entry.id).sort()).toEqual([
      "commandcode/backup", "commandcode/manual", "commandcode/partial", "mixed", "stable",
    ]);
    expect(await store.getPublicModelDetail("commandcode/gone", tenantId, auth)).toBeUndefined();
    expect(listed.find((entry) => entry.id === "stable")?.context_length).toBe(8192);
    const meta = await store.metadataForNames(tenantId, ["stable", "stale", "commandcode/manual"]);
    expect(meta.get("stable")?.contextLimit).toBe(8192);
    expect(meta.get("stale")?.contextLimit).toBeNull();
    expect(meta.get("commandcode/manual")?.contextLimit).toBe(4096);
    const other = await store.listPublicModels(secondTenant, { ...auth, tenant_id: secondTenant });
    expect(other.some((entry) => entry.id === "commandcode/gone")).toBe(true);
    const restricted = await store.listPublicModels(tenantId, {
      ...auth, model_access_mode: "whitelist", model_list: ["stable", "stale"],
    });
    expect(restricted.map((entry) => entry.id)).toEqual(["stable"]);
  });

  test("shared account exclusions apply to platform identities and tenant passthrough", async () => {
    const listed = await store.listPublicModels(null, auth);
    expect(listed.map((entry) => entry.id)).toEqual(["public/visible"]);
    const snapshot = await snapshots.getSnapshot();
    for (const tenant of [tenantId, null]) {
      await expect(engine.plan("public/gone", snapshot, tenant)).rejects.toMatchObject({ code: "model_not_found" });
    }
  });

  test("a successful observation restores the account and its alias after invalidation", async () => {
    await db.update(modelDiscoveryStates).set({ status: "active" })
      .where(eq(modelDiscoveryStates.accountId, "one"));
    invalidatePublicModelCache(tenantId);
    const rebuilt = new InMemoryRouteSnapshotService(createDatabaseSnapshotBuilder(db));
    try {
      const restored = await engine.plan("stale", await rebuilt.getSnapshot(), tenantId);
      expect(restored.candidates.map((c) => c.provider_account_id)).toEqual(["one"]);
      expect(await store.getPublicModelDetail("stale", tenantId, auth)).toBeDefined();
    } finally {
      rebuilt.stop();
      rebuilt.unsubscribe();
    }
  });
});
