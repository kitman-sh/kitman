CREATE TABLE "branch_syncs" (
	"repo_binding_id" text,
	"branch" text,
	"workspace_id" text NOT NULL,
	"base_branch" text NOT NULL,
	"mission_id" text,
	"milestone_id" text,
	"epic_task_id" text,
	"checked_at" timestamp with time zone,
	"synced_at" timestamp with time zone,
	"synced_revision" text,
	"requested_at" timestamp with time zone,
	"requested_revision" text,
	"run_id" text,
	"refusal" text,
	"left_at" timestamp with time zone,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "branch_syncs_pkey" PRIMARY KEY("repo_binding_id","branch")
);
--> statement-breakpoint
CREATE INDEX "branch_syncs_mission_idx" ON "branch_syncs" ("mission_id");--> statement-breakpoint
CREATE INDEX "branch_syncs_run_idx" ON "branch_syncs" ("run_id");--> statement-breakpoint
ALTER TABLE "branch_syncs" ADD CONSTRAINT "branch_syncs_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "branch_syncs" ADD CONSTRAINT "branch_syncs_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "branch_syncs" ADD CONSTRAINT "branch_syncs_milestone_id_milestones_id_fkey" FOREIGN KEY ("milestone_id") REFERENCES "milestones"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "branch_syncs" ADD CONSTRAINT "branch_syncs_epic_task_id_tasks_id_fkey" FOREIGN KEY ("epic_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "branch_syncs" ADD CONSTRAINT "branch_syncs_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;