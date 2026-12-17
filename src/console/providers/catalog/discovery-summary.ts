import { and, eq } from "drizzle-orm";
import type { CartethyiaDatabase } from "../../../persistence/db-handle";
import { modelAliases, modelCombos, modelDiscoveryStates, providerAccounts } from "../../../persistence/schema";
import { globalOrOwnedBy } from "../../../persistence/tenant-scope";
import type { ModelDiscoverySummary } from "./contracts";
import { resolveTargetIds } from "./public-model-projections";

/** Account labels and IDs stay out of the model-read response. */
export async function discoverySummaries(db: CartethyiaDatabase, tenantId: string, providerId: string) {
  const states = await db.select({ state: modelDiscoveryStates })
    .from(modelDiscoveryStates)
    .innerJoin(providerAccounts, eq(providerAccounts.id, modelDiscoveryStates.accountId))
    .where(and(
      eq(modelDiscoveryStates.providerId, providerId),
      eq(providerAccounts.providerId, providerId),
      eq(providerAccounts.status, "active"),
      globalOrOwnedBy(providerAccounts.tenantId, tenantId),
    ));
  const summaries = new Map<string, ModelDiscoverySummary>();
  const since = Date.now() - 24 * 60 * 60 * 1000;
  let checkTargets = false;
  for (const { state } of states) {
    const checkedAt = state.lastCheckedAt.toISOString();
    const item = summaries.get(state.modelId) ?? {
      checkedAt, active: 0, missing: 0, suspended: 0, retired: 0, firstSeenRecently: false,
      metadataChanged: false, affectedCombos: [],
    };
    item[state.status]++;
    if (item.checkedAt < checkedAt) item.checkedAt = checkedAt;
    item.firstSeenRecently ||= !!state.firstSeenAt && state.firstSeenAt.getTime() >= since;
    item.metadataChanged ||= !!state.metadataChangedAt && state.metadataChangedAt.getTime() >= since;
    if (state.status !== "active") checkTargets = true;
    summaries.set(state.modelId, item);
  }
  if (!checkTargets) return summaries;
  const aliases = new Map((await db.select().from(modelAliases).where(eq(modelAliases.tenantId, tenantId)))
    .map(row => [row.alias, row.targetModel]));
  const combos = new Map((await db.select().from(modelCombos).where(eq(modelCombos.tenantId, tenantId)))
    .map(row => [row.name, Array.isArray(row.members) ? row.members.filter((m): m is string => typeof m === "string") : []]));
  const prefix = providerId + "/";
  for (const name of combos.keys()) {
    for (const target of new Set(resolveTargetIds(name, aliases, combos))) {
      const item = summaries.get(target.startsWith(prefix) ? target.slice(prefix.length) : target);
      if (item && (item.missing || item.suspended || item.retired) && !item.affectedCombos.includes(name)) {
        item.affectedCombos.push(name);
      }
    }
  }
  return summaries;
}
