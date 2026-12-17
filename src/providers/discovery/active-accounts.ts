import { and, eq, isNotNull, isNull, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { providerAccounts, providers, tenants } from "../../persistence/schema";

/**
 * Shared by the scheduled scan and the credential read immediately before
 * discovery. Both queries join providers to providerAccounts by provider ID.
 * Routing settings' "enabled" controls rotation, not provider activation.
 */
export function activeDiscoveryAccountFilter(now = new Date()): SQL {
  return and(
    eq(providers.enabled, true),
    eq(providerAccounts.status, "active"),
    or(isNull(providerAccounts.cooldownUntil), lte(providerAccounts.cooldownUntil, now)),
    or(isNull(providerAccounts.lastErrorCategory), ne(providerAccounts.lastErrorCategory, "auth_invalidated")),
    or(
      and(ne(providerAccounts.credentialKind, "none"), isNotNull(providerAccounts.credentialCiphertext)),
      and(eq(providerAccounts.credentialKind, "none"), eq(providers.requiresAccount, false)),
    ),
    or(isNull(providers.tenantId), eq(providers.tenantId, providerAccounts.tenantId)),
    or(
      isNull(providerAccounts.tenantId),
      sql`exists (select 1 from ${tenants} where ${tenants.id} = ${providerAccounts.tenantId}
                  and ${tenants.status} = 'active')`,
    ),
  )!;
}
