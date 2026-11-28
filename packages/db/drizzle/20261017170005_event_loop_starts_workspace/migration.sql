ALTER TABLE "event_loop_starts" DROP CONSTRAINT "event_loop_starts_event_id_events_id_fkey";--> statement-breakpoint
ALTER TABLE "event_loop_starts" ADD COLUMN "workspace_id" text;--> statement-breakpoint
ALTER TABLE "event_loop_starts" ADD COLUMN "project_id" text;--> statement-breakpoint
UPDATE "event_loop_starts" SET "workspace_id" = "events"."workspace_id", "project_id" = "events"."project_id" FROM "events" WHERE "events"."id" = "event_loop_starts"."event_id";--> statement-breakpoint
ALTER TABLE "event_loop_starts" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "event_loop_starts_workspace_created_idx" ON "event_loop_starts" ("workspace_id","created_at");--> statement-breakpoint
ALTER TABLE "event_loop_starts" ADD CONSTRAINT "event_loop_starts_event_workspace_fkey" FOREIGN KEY ("event_id","workspace_id") REFERENCES "events"("id","workspace_id") ON DELETE CASCADE;