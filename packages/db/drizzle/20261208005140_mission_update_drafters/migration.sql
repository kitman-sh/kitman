DROP INDEX "mission_updates_drafted_by_run_uidx";--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "drafted_by_user_id" text;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "drafted_by_agent" text;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "approved_by_user_id" text;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "draft_key" text;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "addressee_user_id" text;--> statement-breakpoint
-- A posted Update was approved by its author, who drafted it unless a Run did; a draft waits for its author.
UPDATE "mission_updates" SET
	"approved_by_user_id" = CASE WHEN "posted_at" IS NOT NULL THEN "author_id" END,
	"addressee_user_id" = CASE WHEN "posted_at" IS NULL THEN "author_id" END,
	"drafted_by_user_id" = CASE WHEN "drafted_by_run_id" IS NULL AND "drafted_at" IS NULL THEN "author_id" END,
	"drafted_by_agent" = CASE WHEN "drafted_by_run_id" IS NOT NULL OR "drafted_at" IS NOT NULL THEN 'agent' END,
	"draft_key" = CASE WHEN "drafted_by_run_id" IS NOT NULL THEN 'run:' || "drafted_by_run_id" END;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_updates_draft_key_uidx" ON "mission_updates" ("mission_id","draft_key");--> statement-breakpoint
CREATE INDEX "mission_updates_drafted_by_run_idx" ON "mission_updates" ("drafted_by_run_id");--> statement-breakpoint
ALTER TABLE "mission_updates" ADD CONSTRAINT "mission_updates_drafted_by_user_id_users_id_fkey" FOREIGN KEY ("drafted_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD CONSTRAINT "mission_updates_approved_by_user_id_users_id_fkey" FOREIGN KEY ("approved_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD CONSTRAINT "mission_updates_addressee_user_id_users_id_fkey" FOREIGN KEY ("addressee_user_id") REFERENCES "users"("id") ON DELETE SET NULL;