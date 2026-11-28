CREATE TABLE "workflow_changes" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text,
	"kind" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"risk_level" text NOT NULL,
	"summary" text NOT NULL,
	"rationale" text,
	"proposal_json" jsonb NOT NULL,
	"approval_policy_json" jsonb NOT NULL,
	"proposed_by_actor_type" text NOT NULL,
	"proposed_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"approved_by_user_id" text,
	"approved_at" timestamp,
	"rejected_by_user_id" text,
	"rejected_at" timestamp,
	"applied_workflow_id" text,
	"applied_workflow_version" integer,
	"applied_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_run_step_states" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_run_id" text NOT NULL,
	"workflow_id" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"step_key" text NOT NULL,
	"sequence" integer NOT NULL,
	"required" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"waiting_for_json" jsonb,
	"safe_result_json" jsonb,
	"failure_summary" text,
	"started_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_runs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"trigger_event" text NOT NULL,
	"trigger_event_id" text NOT NULL,
	"trigger_subject_kind" text NOT NULL,
	"trigger_subject_id" text,
	"trigger_json" jsonb NOT NULL,
	"summary" text,
	"result_metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"started_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_steps" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"workflow_id" text NOT NULL,
	"workflow_version" integer NOT NULL,
	"key" text NOT NULL,
	"sequence" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"required" boolean DEFAULT true NOT NULL,
	"depends_on_json" jsonb DEFAULT '[]' NOT NULL,
	"implementation_kind" text NOT NULL,
	"implementation_json" jsonb NOT NULL,
	"input_schema_json" jsonb NOT NULL,
	"output_schema_json" jsonb NOT NULL,
	"allowed_capabilities_json" jsonb DEFAULT '[]' NOT NULL,
	"retry_policy_json" jsonb NOT NULL,
	"timeout_policy_json" jsonb DEFAULT '{}' NOT NULL,
	"budget_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflows" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"name" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"triggers_json" jsonb DEFAULT '[]' NOT NULL,
	"guards_json" jsonb DEFAULT '[]' NOT NULL,
	"allowed_capabilities_json" jsonb DEFAULT '[]' NOT NULL,
	"budgets_json" jsonb DEFAULT '{}' NOT NULL,
	"approval_policy_json" jsonb NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "workflow_changes_workspace_status_created_idx" ON "workflow_changes" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "workflow_changes_project_status_created_idx" ON "workflow_changes" ("project_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "workflow_changes_workflow_status_idx" ON "workflow_changes" ("workflow_id","status");--> statement-breakpoint
CREATE INDEX "workflow_changes_workflow_project_idx" ON "workflow_changes" ("workflow_id","project_id");--> statement-breakpoint
CREATE INDEX "workflow_changes_proposed_by_actor_idx" ON "workflow_changes" ("proposed_by_actor_type","proposed_by_actor_id");--> statement-breakpoint
CREATE INDEX "workflow_changes_applied_workflow_id_idx" ON "workflow_changes" ("applied_workflow_id");--> statement-breakpoint
CREATE INDEX "workflow_run_step_states_project_id_idx" ON "workflow_run_step_states" ("project_id");--> statement-breakpoint
CREATE INDEX "workflow_run_step_states_run_status_idx" ON "workflow_run_step_states" ("workflow_run_id","status");--> statement-breakpoint
CREATE INDEX "workflow_run_step_states_run_sequence_idx" ON "workflow_run_step_states" ("workflow_run_id","sequence");--> statement-breakpoint
CREATE INDEX "workflow_run_step_states_workflow_step_idx" ON "workflow_run_step_states" ("workflow_id","workflow_version","step_key");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_run_step_states_run_step_uidx" ON "workflow_run_step_states" ("workflow_run_id","step_key");--> statement-breakpoint
CREATE INDEX "workflow_runs_workspace_status_created_idx" ON "workflow_runs" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "workflow_runs_project_status_created_idx" ON "workflow_runs" ("project_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "workflow_runs_workflow_status_idx" ON "workflow_runs" ("workflow_id","status");--> statement-breakpoint
CREATE INDEX "workflow_runs_workflow_project_idx" ON "workflow_runs" ("workflow_id","project_id");--> statement-breakpoint
CREATE INDEX "workflow_runs_trigger_event_id_idx" ON "workflow_runs" ("trigger_event_id");--> statement-breakpoint
CREATE INDEX "workflow_runs_trigger_subject_idx" ON "workflow_runs" ("trigger_subject_kind","trigger_subject_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_id_project_id_uidx" ON "workflow_runs" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_id_workflow_version_uidx" ON "workflow_runs" ("id","workflow_id","workflow_version");--> statement-breakpoint
CREATE INDEX "workflow_steps_project_id_idx" ON "workflow_steps" ("project_id");--> statement-breakpoint
CREATE INDEX "workflow_steps_workflow_project_idx" ON "workflow_steps" ("workflow_id","project_id");--> statement-breakpoint
CREATE INDEX "workflow_steps_workflow_version_sequence_idx" ON "workflow_steps" ("workflow_id","workflow_version","sequence");--> statement-breakpoint
CREATE INDEX "workflow_steps_implementation_kind_idx" ON "workflow_steps" ("implementation_kind");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_steps_workflow_version_key_uidx" ON "workflow_steps" ("workflow_id","workflow_version","key");--> statement-breakpoint
CREATE INDEX "workflows_workspace_project_status_version_idx" ON "workflows" ("workspace_id","project_id","status","version");--> statement-breakpoint
CREATE INDEX "workflows_project_id_idx" ON "workflows" ("project_id");--> statement-breakpoint
CREATE INDEX "workflows_created_by_actor_idx" ON "workflows" ("created_by_actor_type","created_by_actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_id_project_id_uidx" ON "workflows" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_id_version_uidx" ON "workflows" ("id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "workflows_id_project_version_uidx" ON "workflows" ("id","project_id","version");--> statement-breakpoint
ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_applied_workflow_id_workflows_id_fkey" FOREIGN KEY ("applied_workflow_id") REFERENCES "workflows"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id");--> statement-breakpoint
ALTER TABLE "workflow_changes" ADD CONSTRAINT "workflow_changes_applied_workflow_project_fkey" FOREIGN KEY ("applied_workflow_id","project_id") REFERENCES "workflows"("id","project_id");--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_workflow_run_id_workflow_runs_id_fkey" FOREIGN KEY ("workflow_run_id") REFERENCES "workflow_runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_run_project_fkey" FOREIGN KEY ("workflow_run_id","project_id") REFERENCES "workflow_runs"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_run_workflow_version_fkey" FOREIGN KEY ("workflow_run_id","workflow_id","workflow_version") REFERENCES "workflow_runs"("id","workflow_id","workflow_version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_run_step_states" ADD CONSTRAINT "workflow_run_step_states_workflow_step_fkey" FOREIGN KEY ("workflow_id","workflow_version","step_key") REFERENCES "workflow_steps"("workflow_id","workflow_version","key") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_id_workflows_id_fkey" FOREIGN KEY ("workflow_id") REFERENCES "workflows"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_project_fkey" FOREIGN KEY ("workflow_id","project_id") REFERENCES "workflows"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_workflow_version_fkey" FOREIGN KEY ("workflow_id","workflow_version") REFERENCES "workflows"("id","version") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;