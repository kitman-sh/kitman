DROP INDEX "live_events_project_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_project_created_idx" ON "live_events" ("project_id","created_at","id") WHERE "project_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "live_events_team_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_team_created_idx" ON "live_events" ("team_id","created_at","id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "live_events_task_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_task_created_idx" ON "live_events" ("task_id","created_at","id") WHERE "task_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "live_events_session_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_session_created_idx" ON "live_events" ("session_id","created_at","id") WHERE "session_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "live_events_step_attempt_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_step_attempt_created_idx" ON "live_events" ("step_attempt_id","created_at","id") WHERE "step_attempt_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "live_events_recipient_created_idx";--> statement-breakpoint
CREATE INDEX "live_events_recipient_created_idx" ON "live_events" ("recipient_user_id","created_at","id") WHERE "recipient_user_id" IS NOT NULL;