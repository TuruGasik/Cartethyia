import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { CartethyiaDatabase } from "../../persistence/db-handle";
import { modelDiscoveryStates, models } from "../../persistence/schema";
import type { ModelDefinition } from "../provider-model-definition";
import { MAX_UPSTREAM_LIST_ITEMS, sanitizeUpstreamLabel } from "../provider-sanitize";

type State = typeof modelDiscoveryStates.$inferSelect;
type Model = Pick<typeof models.$inferSelect, "modelId" | "source" | "serviceKind">;
const RETIRE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const SUSPEND_AFTER = 3;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** One successful account listing is one observation. Never age a roster on an
 * empty/error response, or infer a retirement from a different account. */
export function planReconciliation(
  providerId: string,
  accountId: string,
  roster: readonly ModelDefinition[],
  existing: readonly Model[],
  previous: readonly State[],
  now: Date,
): { states: State[]; definitions: ModelDefinition[] } | null {
  if (!roster.length || roster.length > MAX_UPSTREAM_LIST_ITEMS ||
      roster.some(row => !row.modelId || sanitizeUpstreamLabel(row.modelId) !== row.modelId)) return null;

  const manual = new Set(existing.filter(row => row.source === "manual").map(row => row.modelId));
  const known = new Set(existing.filter(row => row.serviceKind === "llm" &&
    (row.source === "builtin" || row.source === "discovered" || row.source === "auto_free"))
    .map(row => row.modelId));
  const prior = new Map(previous.map(row => [row.modelId, row]));
  const live = new Map(roster.map(row => [row.modelId, row]));
  const baseline = [...known].filter(id => !manual.has(id) &&
    !["suspended", "retired"].includes(prior.get(id)?.status ?? ""));
  const missing = baseline.filter(id => !live.has(id));
  // A mass disappearance needs three matching snapshots. A changing partial
  // response cannot accumulate enough misses to quarantine the whole catalog.
  const pending = missing.length && missing.length * 2 >= baseline.length
    ? digest([...live.keys()].sort()) : null;
  const states: State[] = [];
  for (const modelId of new Set([...known, ...live.keys()])) {
    if (manual.has(modelId)) continue;
    const old = prior.get(modelId);
    const model = live.get(modelId);
    const identity = { accountId, providerId, modelId, lastCheckedAt: now };
    if (model) {
      const metadataFingerprint = model.partialMetadata ? old?.metadataFingerprint ?? null : digest([model.wireFamily, model.endpointPath, model.contextLimit,
        model.outputLimit, model.modalities, model.reasoning, model.toolCall, model.minimumPlan,
        model.reasoningEfforts, model.freeTier, model.proOnly, model.cost]);
      states.push({
        ...identity, status: "active", consecutiveMisses: 0, pendingRosterHash: null,
        firstSeenAt: old?.firstSeenAt ?? now, lastSeenAt: now, firstMissingAt: null,
        metadataFingerprint,
        metadataChangedAt: old?.metadataFingerprint && old.metadataFingerprint !== metadataFingerprint
          ? now : old?.metadataChangedAt ?? null,
      });
      continue;
    }
    const blocked = old?.status === "suspended" || old?.status === "retired";
    const reset = !blocked && pending !== null && old?.pendingRosterHash !== pending;
    const consecutiveMisses = reset ? 1 : (old?.consecutiveMisses ?? 0) + 1;
    const firstMissingAt = reset ? now : old?.firstMissingAt ?? now;
    const status = !blocked && consecutiveMisses < SUSPEND_AFTER ? "missing"
      : now.getTime() - firstMissingAt.getTime() >= RETIRE_AFTER_MS ? "retired" : "suspended";
    states.push({
      ...identity, status, consecutiveMisses, firstMissingAt,
      pendingRosterHash: status === "missing" ? pending : null,
      firstSeenAt: old?.firstSeenAt ?? null, lastSeenAt: old?.lastSeenAt ?? null,
      metadataFingerprint: old?.metadataFingerprint ?? null, metadataChangedAt: old?.metadataChangedAt ?? null,
    });
  }
  // A failed supplementary lookup can confirm membership, but cannot revoke
  // image support or replace an existing output cap with a default.
  return { states, definitions: roster.filter(row =>
    !manual.has(row.modelId) && !(row.partialMetadata && known.has(row.modelId))) };
}

/** Fetch happens before opening the transaction. Only verified definitions go
 * through the same endpoint resolution as the interactive discovery path. */
export async function reconcileCatalog(
  db: CartethyiaDatabase,
  providerId: string,
  accountId: string,
  roster: readonly ModelDefinition[],
  persist: (tx: CartethyiaDatabase, definitions: ModelDefinition[]) => Promise<{ synced: number }>,
): Promise<{ synced: number; observed: number }> {
  return db.transaction(async tx => {
    const existing = await tx.select({ modelId: models.modelId, source: models.source, serviceKind: models.serviceKind })
      .from(models).where(eq(models.providerId, providerId));
    const previous = await tx.select().from(modelDiscoveryStates).where(eq(modelDiscoveryStates.accountId, accountId));
    const plan = planReconciliation(providerId, accountId, roster, existing, previous, new Date());
    if (!plan) return { synced: 0, observed: 0 };
    const result = await persist(tx, plan.definitions);
    for (let offset = 0; offset < plan.states.length; offset += 400) {
      await tx.insert(modelDiscoveryStates).values(plan.states.slice(offset, offset + 400))
        .onConflictDoUpdate({
          target: [modelDiscoveryStates.accountId, modelDiscoveryStates.modelId],
          set: {
            status: sql`excluded.status`,
            consecutiveMisses: sql`excluded.consecutive_misses`,
            firstSeenAt: sql`excluded.first_seen_at`,
            lastSeenAt: sql`excluded.last_seen_at`,
            firstMissingAt: sql`excluded.first_missing_at`,
            lastCheckedAt: sql`excluded.last_checked_at`,
            metadataFingerprint: sql`excluded.metadata_fingerprint`,
            metadataChangedAt: sql`excluded.metadata_changed_at`,
            pendingRosterHash: sql`excluded.pending_roster_hash`,
          },
        });
    }
    return { ...result, observed: plan.states.length };
  });
}
