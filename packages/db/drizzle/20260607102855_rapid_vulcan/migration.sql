CREATE TABLE "change_request_reviews" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"change_request_id" text NOT NULL,
	"task_id" text NOT NULL,
	"session_id" text,
	"agent_run_id" text,
	"reviewer_actor_type" text,
	"reviewer_actor_id" text,
	"outcome" text NOT NULL,
	"summary" text NOT NULL,
	"provider_action_refs_json" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "change_requests" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"agent_run_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"owner" text NOT NULL,
	"repository_name" text NOT NULL,
	"url" text NOT NULL,
	"external_id" text NOT NULL,
	"title" text NOT NULL,
	"source_branch" text NOT NULL,
	"target_branch" text NOT NULL,
	"status" text NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"provider_metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"last_observed_at" timestamp NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_id_project_id_uidx" ON "agent_runs" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_id_task_id_uidx" ON "agent_runs" ("id","task_id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_project_id_idx" ON "change_request_reviews" ("project_id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_change_request_created_idx" ON "change_request_reviews" ("change_request_id","created_at","id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_task_created_idx" ON "change_request_reviews" ("task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_agent_run_id_idx" ON "change_request_reviews" ("agent_run_id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_session_id_idx" ON "change_request_reviews" ("session_id");--> statement-breakpoint
CREATE INDEX "change_request_reviews_outcome_idx" ON "change_request_reviews" ("outcome");--> statement-breakpoint
CREATE INDEX "change_request_reviews_reviewer_actor_idx" ON "change_request_reviews" ("reviewer_actor_type","reviewer_actor_id");--> statement-breakpoint
CREATE INDEX "change_requests_workspace_status_updated_idx" ON "change_requests" ("workspace_id","status","updated_at","id");--> statement-breakpoint
CREATE INDEX "change_requests_project_status_updated_idx" ON "change_requests" ("project_id","status","updated_at","id");--> statement-breakpoint
CREATE INDEX "change_requests_task_status_created_idx" ON "change_requests" ("task_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "change_requests_agent_run_id_idx" ON "change_requests" ("agent_run_id");--> statement-breakpoint
CREATE INDEX "change_requests_repo_binding_id_idx" ON "change_requests" ("repo_binding_id");--> statement-breakpoint
CREATE INDEX "change_requests_created_by_actor_idx" ON "change_requests" ("created_by_actor_type","created_by_actor_id");--> statement-breakpoint
CREATE UNIQUE INDEX "change_requests_provider_external_uidx" ON "change_requests" ("project_id","provider","host","owner","repository_name","external_id");--> statement-breakpoint
CREATE UNIQUE INDEX "change_requests_id_project_id_uidx" ON "change_requests" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "change_requests_id_task_id_uidx" ON "change_requests" ("id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_bindings_id_project_id_uidx" ON "repo_bindings" ("id","project_id");--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_agent_run_id_agent_runs_id_fkey" FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_change_request_project_fkey" FOREIGN KEY ("change_request_id","project_id") REFERENCES "change_requests"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_change_request_task_fkey" FOREIGN KEY ("change_request_id","task_id") REFERENCES "change_requests"("id","task_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_session_task_fkey" FOREIGN KEY ("session_id","task_id") REFERENCES "work_sessions"("id","task_id");--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_agent_run_project_fkey" FOREIGN KEY ("agent_run_id","project_id") REFERENCES "agent_runs"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_request_reviews" ADD CONSTRAINT "change_request_reviews_agent_run_task_fkey" FOREIGN KEY ("agent_run_id","task_id") REFERENCES "agent_runs"("id","task_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_agent_run_id_agent_runs_id_fkey" FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_agent_run_project_fkey" FOREIGN KEY ("agent_run_id","project_id") REFERENCES "agent_runs"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_agent_run_task_fkey" FOREIGN KEY ("agent_run_id","task_id") REFERENCES "agent_runs"("id","task_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_repo_binding_project_fkey" FOREIGN KEY ("repo_binding_id","project_id") REFERENCES "repo_bindings"("id","project_id");
