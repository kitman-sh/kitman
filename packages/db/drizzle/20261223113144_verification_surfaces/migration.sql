CREATE TABLE "task_evidence" (
	"task_id" text,
	"run_file_id" text,
	"workspace_id" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_evidence_pkey" PRIMARY KEY("task_id","run_file_id")
);--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "skipped_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "surfaces_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "surfaces_read_json" jsonb;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "avatar_url" text;--> statement-breakpoint
CREATE INDEX "runs_workspace_loop_created_idx" ON "runs" ("workspace_id","loop_id","created_at","id") WHERE "parent_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_evidence_run_file_idx" ON "task_evidence" ("run_file_id");--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_run_file_id_run_files_id_fkey" FOREIGN KEY ("run_file_id") REFERENCES "run_files"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "task_evidence_workspace_fence" BEFORE INSERT ON "task_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();