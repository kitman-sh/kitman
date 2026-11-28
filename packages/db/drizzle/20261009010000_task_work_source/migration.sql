ALTER TABLE "tasks" ADD COLUMN "work_source_kind" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "work_source_connection_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "work_source_external_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "work_source_url" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "work_source_key" text;--> statement-breakpoint
CREATE INDEX "tasks_work_source_key_idx" ON "tasks" ("project_id","work_source_key");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_work_source_kind_check" CHECK ("work_source_kind" IS NULL OR "work_source_kind" IN ('tracker', 'plan_ticket', 'words'));