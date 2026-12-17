import { and, eq, inArray } from "drizzle-orm";
import type { CartethyiaDatabase } from "../../persistence/db-handle";
import { modelDiscoveryStates, providerAccounts } from "../../persistence/schema";
import { globalOrOwnedBy } from "../../persistence/tenant-scope";

/** Qualified provider/model ID → accounts that no longer serve it. */
export type ModelExclusions = ReadonlyMap<string, ReadonlySet<string>>;

// Missing observations are still inside the grace period.
const confirmedAbsence = () => inArray(modelDiscoveryStates.status, ["suspended", "retired"]);

/** Routing builds a single snapshot for all tenants. */
export async function readModelExclusions(db: CartethyiaDatabase): Promise<ModelExclusions> {
  const rows = await db.select({
    accountId: modelDiscoveryStates.accountId,
    providerId: modelDiscoveryStates.providerId,
    modelId: modelDiscoveryStates.modelId,
  }).from(modelDiscoveryStates).where(confirmedAbsence());
  const excluded = new Map<string, Set<string>>();
  for (const row of rows) {
    const qualified = `${row.providerId}/${row.modelId}`;
    const accounts = excluded.get(qualified) ?? new Set<string>();
    accounts.add(row.accountId);
    excluded.set(qualified, accounts);
  }
  return excluded;
}

/**
 * The public listing requires a configured tenant account. Shared accounts
 * also count as alternatives when checking for a confirmed absence. Keeping
 * the state filter on the join preserves accounts with no observations.
 */
export async function readPublicModelAccess(db: CartethyiaDatabase, tenantId: string | null) {
  const accounts = await db.select({
    accountId: providerAccounts.id,
    providerId: providerAccounts.providerId,
    tenantId: providerAccounts.tenantId,
    modelId: modelDiscoveryStates.modelId,
  }).from(providerAccounts).leftJoin(modelDiscoveryStates, and(
    eq(modelDiscoveryStates.accountId, providerAccounts.id),
    eq(modelDiscoveryStates.providerId, providerAccounts.providerId),
    confirmedAbsence(),
  )).where(and(
    globalOrOwnedBy(providerAccounts.tenantId, tenantId),
    eq(providerAccounts.status, "active"),
  ));
  const configured = new Set<string>();
  const byProvider = new Map<string, { accounts: Set<string>; misses: Map<string, number> }>();
  for (const row of accounts) {
    if (row.tenantId === tenantId) configured.add(row.providerId);
    const group = byProvider.get(row.providerId) ?? { accounts: new Set<string>(), misses: new Map<string, number>() };
    group.accounts.add(row.accountId);
    if (row.modelId !== null) {
      // The primary key guarantees at most one observation per account and ID.
      group.misses.set(row.modelId, (group.misses.get(row.modelId) ?? 0) + 1);
    }
    byProvider.set(row.providerId, group);
  }
  const hidden = new Set<string>();
  for (const [providerId, group] of byProvider) {
    for (const [modelId, count] of group.misses) {
      if (count === group.accounts.size) hidden.add(`${providerId}/${modelId}`);
    }
  }
  return { configured, hidden };
}
