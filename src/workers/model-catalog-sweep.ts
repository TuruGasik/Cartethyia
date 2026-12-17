import { and, eq, gt, notExists, sql } from "drizzle-orm";
import { log } from "../observability/logger";
import type { CartethyiaDatabase } from "../persistence/db-handle";
import { modelDiscoveryStates, providerAccounts, providers } from "../persistence/schema";
import { DISCOVERY_BACKED_PROVIDER_IDS } from "../providers/configured-provider";
import { activeDiscoveryAccountFilter } from "../providers/discovery/active-accounts";
import { isBundledProviderId } from "../providers/provider-contracts";
import type { BundledProviderId } from "../providers/provider-metadata";
import type { ProviderRegistry } from "../providers/provider-registry";
import type { ScheduledTask } from "./scheduler";
import { runSweep } from "./sweep-runner";

const INTERVAL_MS = 2 * 60 * 60_000;
// Allow one sweep budget of jitter, since lastCheckedAt includes network time.
const PASS_BUDGET_MS = 45_000;
const MAX_ACCOUNTS_PER_PASS = 40;

// Missing IDs are evidence only from a live, full listing. A picker that can
// silently return a static fallback (e.g. InferHub), a recommendation list
// (Cline), or part of the account's models (ZCode) remains manual.
const LIVE_LISTINGS: ReadonlySet<BundledProviderId> = new Set<BundledProviderId>([
  ...DISCOVERY_BACKED_PROVIDER_IDS,
  "commandcode", "grok", "kilo", "devin", "cursor",
  "openai", "anthropic", "xai", "opencode-zen", "opencode-go",
  "cerebras", "deepseek", "ollamacloud", "vercel", "qwen-portal",
  "minimax", "minimaxcode", "minimaxcodecn", "umans",
]);

interface CatalogSweepDeps {
  readonly db: CartethyiaDatabase;
  readonly registry: Pick<ProviderRegistry, "hasModelDiscovery" | "upstreamHostFor">;
  readonly reconcile: (tenantId: string | null, providerId: string, accountId: string) => Promise<unknown>;
}

async function listDueAccounts(db: CartethyiaDatabase) {
  const cutoff = new Date(Date.now() - INTERVAL_MS + PASS_BUDGET_MS);
  return db
    .select({
      accountId: providerAccounts.id,
      providerId: providerAccounts.providerId,
      tenantId: providerAccounts.tenantId,
      providerOwner: providers.tenantId,
      baseUrl: providers.baseUrl,
    })
    .from(providerAccounts)
    .innerJoin(providers, eq(providers.id, providerAccounts.providerId))
    .where(and(
      activeDiscoveryAccountFilter(),
      notExists(db.select({ one: sql`1` }).from(modelDiscoveryStates).where(and(
        eq(modelDiscoveryStates.accountId, providerAccounts.id),
        gt(modelDiscoveryStates.lastCheckedAt, cutoff),
      ))),
    ))
    .orderBy(providerAccounts.id);
}

type DiscoveryTarget = Awaited<ReturnType<typeof listDueAccounts>>[number];

function supportsReconciliation(target: DiscoveryTarget, registry: CatalogSweepDeps["registry"]): boolean {
  const { providerId, providerOwner, baseUrl } = target;
  if (isBundledProviderId(providerId)) {
    return LIVE_LISTINGS.has(providerId) && registry.hasModelDiscovery(providerId);
  }
  // Custom providers use the generic listing reader. Do not fetch from a
  // stale, unregistered or ownerless URL. The binding validates each request.
  if (!providerOwner || !baseUrl) return false;
  const host = registry.upstreamHostFor(providerId);
  if (!host || !URL.canParse(baseUrl)) return false;
  const url = new URL(baseUrl);
  return (url.protocol === "https:" || url.protocol === "http:") &&
    url.hostname === host.hostname && Number(url.port || (url.protocol === "https:" ? 443 : 80)) === host.port;
}

export function createModelCatalogSyncTask(deps: CatalogSweepDeps): ScheduledTask {
  // Resume after the last attempted account, even if a slow or failing
  // upstream consumed the pass. Do not let one provider starve the others.
  let cursor = "";
  return {
    name: "model-catalog-sync",
    intervalMs: INTERVAL_MS,
    initialDelayMs: 135_000,
    deferWhenBusy: true,
    shared: true,
    run: () => runSweep({
      name: "model-catalog-sync",
      list: () => listDueAccounts(deps.db),
      eligible: (target) => supportsReconciliation(target, deps.registry),
      select: (items) => {
        const next = Math.max(0, items.findIndex((item) => item.accountId > cursor));
        const batch = [...items.slice(next), ...items.slice(0, next)].slice(0, MAX_ACCOUNTS_PER_PASS);
        return { batch, skipped: items.length - batch.length };
      },
      // Accounts can update the same provider's model rows.
      maxConcurrency: 1,
      budgetMs: PASS_BUDGET_MS,
      run: async ({ tenantId, providerId, accountId }) => {
        cursor = accountId;
        await deps.reconcile(tenantId, providerId, accountId);
      },
      onItemError: ({ providerId }) => {
        // Upstream errors can contain request headers and credential-bearing URLs.
        log.warn("[model-catalog-sync] Discovery failed", { providerId });
      },
    }),
  };
}
