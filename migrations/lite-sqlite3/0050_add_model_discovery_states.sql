-- Discovery observations are scoped to one account and independent of model routes.
CREATE TABLE IF NOT EXISTS "model_discovery_states" (
  "provider_id" text NOT NULL REFERENCES "providers"("id") ON DELETE CASCADE,
  "account_id" text NOT NULL REFERENCES "provider_accounts"("id") ON DELETE CASCADE,
  "model_id" text NOT NULL,
  "status" text NOT NULL,
  "consecutive_misses" integer NOT NULL DEFAULT 0,
  "first_seen_at" text,
  "last_seen_at" text,
  "first_missing_at" text,
  "last_checked_at" text NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  "metadata_fingerprint" text,
  "metadata_changed_at" text,
  "pending_roster_hash" text,
  PRIMARY KEY ("account_id", "model_id"),
  CONSTRAINT "model_discovery_states_status_check" CHECK ("status" IN ('active', 'missing', 'suspended', 'retired')),
  CONSTRAINT "model_discovery_states_misses_check" CHECK ("consecutive_misses" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_discovery_states_provider_idx" ON "model_discovery_states" ("provider_id");
