CREATE TABLE IF NOT EXISTS "agent_launch_snapshots" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"kind" text NOT NULL,
	"version" integer NOT NULL,
	"content_json" jsonb NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "agent_environment_snapshot_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "agent_sandbox_policy_snapshot_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "delivery_policy_json" jsonb;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "completion_outcome" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "delivery_summary_json" jsonb;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_launch_snapshots_project_id_idx" ON "agent_launch_snapshots" ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_launch_snapshots_task_kind_created_idx" ON "agent_launch_snapshots" ("task_id","kind","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_environment_snapshot_id_idx" ON "agent_runs" ("agent_environment_snapshot_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_sandbox_policy_snapshot_id_idx" ON "agent_runs" ("agent_sandbox_policy_snapshot_id");--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.agent_launch_snapshots') AND conname = 'agent_launch_snapshots_project_id_projects_id_fkey') THEN
		ALTER TABLE "agent_launch_snapshots" ADD CONSTRAINT "agent_launch_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.agent_launch_snapshots') AND conname = 'agent_launch_snapshots_task_id_tasks_id_fkey') THEN
		ALTER TABLE "agent_launch_snapshots" ADD CONSTRAINT "agent_launch_snapshots_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.agent_launch_snapshots') AND conname = 'agent_launch_snapshots_task_project_fkey') THEN
		ALTER TABLE "agent_launch_snapshots" ADD CONSTRAINT "agent_launch_snapshots_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.agent_runs') AND conname = 'agent_runs_5V5tuw9nh9JR_fkey') THEN
		ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_5V5tuw9nh9JR_fkey" FOREIGN KEY ("agent_environment_snapshot_id") REFERENCES "agent_launch_snapshots"("id") ON DELETE SET NULL;
	END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.agent_runs') AND conname = 'agent_runs_Pjv3IOPBgHZ2_fkey') THEN
		ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_Pjv3IOPBgHZ2_fkey" FOREIGN KEY ("agent_sandbox_policy_snapshot_id") REFERENCES "agent_launch_snapshots"("id") ON DELETE SET NULL;
	END IF;
END $$;
