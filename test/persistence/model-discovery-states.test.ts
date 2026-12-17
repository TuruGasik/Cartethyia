import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { fullSchema, type CartethyiaDatabase } from "../../src/persistence/db-handle";
import { applySqliteMigrations, buildSqliteHandle, createSqliteDatabase } from "../../src/persistence/db-sqlite";
import { modelDiscoveryStates, providerAccounts, providers } from "../../src/persistence/schema";
import { createRunId, dbDescribe, withRollback } from "../helpers/database";

async function checkAccountIsolation(db: CartethyiaDatabase): Promise<void> {
  const providerId = createRunId("discovery");
  const modelId = "vendor/model";
  const first = randomUUID();
  const second = randomUUID();
  const now = new Date("2026-11-30T10:11:12.345Z");
  await db.insert(providers).values({ id: providerId });
  await db.insert(providerAccounts).values([
    { id: first, providerId, label: "first", credentialKind: "api_key" },
    { id: second, providerId, label: "second", credentialKind: "api_key" },
  ]);
  const active = {
    accountId: first, providerId, modelId, status: "active",
    firstSeenAt: now, lastSeenAt: now, lastCheckedAt: now, metadataFingerprint: "initial",
  } as const;
  await db.insert(modelDiscoveryStates).values([
    active,
    {
      accountId: second, providerId, modelId, status: "missing", consecutiveMisses: 1,
      firstMissingAt: now, lastCheckedAt: now, pendingRosterHash: "partial",
    },
  ]);
  await db.insert(modelDiscoveryStates).values(active).onConflictDoUpdate({
    target: [modelDiscoveryStates.accountId, modelDiscoveryStates.modelId],
    set: { metadataFingerprint: "changed", metadataChangedAt: now },
  });
  const read = () => db.select().from(modelDiscoveryStates).where(eq(modelDiscoveryStates.providerId, providerId));
  const rows = await read();
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.accountId === first)).toMatchObject({
    ...active, consecutiveMisses: 0, firstMissingAt: null, pendingRosterHash: null,
    metadataFingerprint: "changed", metadataChangedAt: now,
  });
  await db.delete(providerAccounts).where(eq(providerAccounts.id, first));
  const remaining = await read();
  expect(remaining).toHaveLength(1);
  expect(remaining[0]).toMatchObject({
    accountId: second, status: "missing", consecutiveMisses: 1, firstSeenAt: null, lastSeenAt: null,
    firstMissingAt: now, pendingRosterHash: "partial", metadataFingerprint: null, metadataChangedAt: null,
  });
}

test("SQLite model discovery state upserts and cascades per account", async () => {
  const sqlite = createSqliteDatabase(":memory:");
  try {
    await applySqliteMigrations(sqlite);
    await checkAccountIsolation(buildSqliteHandle(sqlite).db);
    expect(() => sqlite.exec("UPDATE model_discovery_states SET status = 'unknown'")).toThrow(/CHECK/);
    expect(() => sqlite.exec("UPDATE model_discovery_states SET consecutive_misses = -1")).toThrow(/CHECK/);
  } finally {
    sqlite.close();
  }
});

dbDescribe("PostgreSQL model discovery state", () => {
  test("upserts and cascades per account", async () => {
    await withRollback((client) => checkAccountIsolation(drizzle(client, { schema: fullSchema })));
  });
});
