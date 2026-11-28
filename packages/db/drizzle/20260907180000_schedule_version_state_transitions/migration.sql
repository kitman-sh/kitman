DROP INDEX IF EXISTS "schedule_versions_schedule_digest_uidx";
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_versions_schedule_digest_idx" ON "schedule_versions" ("schedule_id", "definition_digest");
