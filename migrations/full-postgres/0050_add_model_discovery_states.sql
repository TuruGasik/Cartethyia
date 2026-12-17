-- Discovery observations are scoped to one account and independent of model routes.
CREATE TABLE IF NOT EXISTS "model_discovery_states" (
  "provider_id" text NOT NULL REFERENCES "providers"("id") ON DELETE CASCADE,
  "account_id" uuid NOT NULL REFERENCES "provider_accounts"("id") ON DELETE CASCADE,
  "model_id" text NOT NULL,
  "status" text NOT NULL,
  "consecutive_misses" integer NOT NULL DEFAULT 0,
  "first_seen_at" timestamptz,
  "last_seen_at" timestamptz,
  "first_missing_at" timestamptz,
  "last_checked_at" timestamptz NOT NULL DEFAULT now(),
  "metadata_fingerprint" text,
  "metadata_changed_at" timestamptz,
  "pending_roster_hash" text,
  PRIMARY KEY ("account_id", "model_id"),
  CONSTRAINT "model_discovery_states_status_check" CHECK ("status" IN ('active', 'missing', 'suspended', 'retired')),
  CONSTRAINT "model_discovery_states_misses_check" CHECK ("consecutive_misses" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_discovery_states_provider_idx" ON "model_discovery_states" ("provider_id");
