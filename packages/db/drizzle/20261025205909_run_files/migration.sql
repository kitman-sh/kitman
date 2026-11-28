CREATE TABLE "run_files" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"codebase_id" text,
	"task_id" text,
	"run_id" text NOT NULL,
	"step" text NOT NULL,
	"step_attempt_id" text,
	"verification_id" text,
	"made_by" text NOT NULL,
	"purpose" text DEFAULT 'evidence' NOT NULL,
	"name" text NOT NULL,
	"caption" text,
	"content_type" text NOT NULL,
	"kind" text NOT NULL,
	"byte_size" bigint NOT NULL,
	"sha256" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"removed_by" text,
	"removed_at" timestamp,
	"object_key" text NOT NULL,
	"upload_id" text,
	"slot_expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "run_files_made_by_check" CHECK ("made_by" IN ('program', 'agent', 'check')),
	CONSTRAINT "run_files_purpose_check" CHECK ("purpose" IN ('evidence', 'checkpoint')),
	CONSTRAINT "run_files_kind_check" CHECK ("kind" IN ('image', 'video', 'html', 'text', 'other')),
	CONSTRAINT "run_files_status_check" CHECK ("status" IN ('uploading', 'available', 'rejected', 'refused', 'removing', 'removed', 'expired')),
	CONSTRAINT "run_files_byte_size_check" CHECK ("byte_size" >= 0)
);
--> statement-breakpoint
ALTER TABLE "run_artifacts" ADD COLUMN "file_ids" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "storage_disposals" ADD COLUMN "upload_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "run_files_name_uidx" ON "run_files" ("run_id","step",coalesce("step_attempt_id", "verification_id", ''),"name") WHERE "status" NOT IN ('refused', 'rejected');--> statement-breakpoint
CREATE INDEX "run_files_workspace_run_idx" ON "run_files" ("workspace_id","run_id","created_at");--> statement-breakpoint
CREATE INDEX "run_files_workspace_codebase_idx" ON "run_files" ("workspace_id","codebase_id");--> statement-breakpoint
CREATE INDEX "run_files_workspace_task_idx" ON "run_files" ("workspace_id","task_id");--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_codebase_id_projects_id_fkey" FOREIGN KEY ("codebase_id") REFERENCES "projects"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_verification_id_run_verifications_id_fkey" FOREIGN KEY ("verification_id") REFERENCES "run_verifications"("id") ON DELETE CASCADE;