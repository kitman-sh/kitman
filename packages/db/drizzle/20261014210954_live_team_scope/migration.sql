ALTER TABLE "live_events" ADD COLUMN "team_id" text;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "invalidation_keys" jsonb;--> statement-breakpoint
CREATE INDEX "live_events_team_created_idx" ON "live_events" ("team_id","created_at","id");