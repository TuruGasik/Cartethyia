import type { NetworkPoolSelector } from "../../../network/pool/selector";
import type { ValidatedNetworkBindingFactory } from "../../../network/egress/factory";
import type { CartethyiaDatabase } from "../../../persistence/db-handle";
import { ConsoleDomainError } from "../../shared/errors";
import { and, eq } from "drizzle-orm";
import { networkPools, providerRoutingSettings } from "../../../persistence/schema";
import { globalOrOwnedBy, resolveTenantOverride } from "../../../persistence/tenant-scope";
import { DEFAULT_PROXY_SKIP_PROVIDER_IDS } from "../../../providers/provider-metadata";
import type { ProbeOutboundBinding } from "../../../providers/discovery/probing-service";

/** Manual and scheduled discovery must share tenant egress and pool capacity. */
export function createProbeOutboundResolver(ctx: {
  readonly db: CartethyiaDatabase;
  readonly poolSelector: Pick<NetworkPoolSelector, "tryAcquireAvailablePool">;
  readonly networkBindingFactory: Pick<ValidatedNetworkBindingFactory, "fetch" | "http2Bidi">;
}) {
  return async (tenantId: string | null, providerId?: string): Promise<ProbeOutboundBinding> => {
    let bypass = false;
    if (providerId) {
      const rows = await ctx.db
        .select({
          tenantId: providerRoutingSettings.tenantId,
          skipProxy: providerRoutingSettings.skipProxy,
        })
        .from(providerRoutingSettings)
        .where(
          and(
            eq(providerRoutingSettings.providerId, providerId),
            globalOrOwnedBy(providerRoutingSettings.tenantId, tenantId),
          ),
        );
      const tenantSetting = rows.find((row) => row.tenantId === tenantId)?.skipProxy;
      const globalSetting = rows.find((row) => row.tenantId === null)?.skipProxy;
      bypass = resolveTenantOverride(
        tenantSetting,
        globalSetting,
        DEFAULT_PROXY_SKIP_PROVIDER_IDS.has(providerId),
      );
    }

    // A shared account has no tenant pool to borrow.
    if (!bypass && tenantId !== null) {
      const activePools = await ctx.db
        .select({
          id: networkPools.id,
          maxInflight: networkPools.maxInflight,
          weight: networkPools.weight,
        })
        .from(networkPools)
        .where(and(eq(networkPools.tenantId, tenantId), eq(networkPools.status, "active")));

      if (activePools.length > 0) {
        const limits: Record<string, number> = {};
        const weights: Record<string, number> = {};
        for (const p of activePools) {
          limits[p.id] = p.maxInflight ?? 10;
          weights[p.id] = p.weight ?? 100;
        }
        const slot = await ctx.poolSelector.tryAcquireAvailablePool(
          activePools.map((p) => p.id),
          providerId ?? "default",
          limits,
          weights,
        );
        if (slot) {
          return {
            fetch: ctx.networkBindingFactory.fetch(slot.poolId, tenantId),
            http2Bidi: ctx.networkBindingFactory.http2Bidi(slot.poolId, tenantId),
            networkPoolId: slot.poolId,
            release: slot.release,
          };
        }
        // Every pool is saturated or cooling down: fail closed with an
        // explicit 503 rather than pinning the first pool and bypassing its
        // capacity accounting and cooldown.
        throw new ConsoleDomainError(
          "pool_unavailable",
          503,
          `All network pools are saturated for provider ${providerId ?? "default"}`,
        );
      }
    }

    return {
      fetch: ctx.networkBindingFactory.fetch(undefined, tenantId ?? undefined),
      http2Bidi: ctx.networkBindingFactory.http2Bidi(undefined, tenantId ?? undefined),
    };
  };
}
