CREATE TABLE "context_feedback" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"context_pack_id" text NOT NULL,
	"session_id" text,
	"agent_run_id" text,
	"kind" text NOT NULL,
	"retrieval_ref_kind" text,
	"retrieval_ref_id" text,
	"content" text NOT NULL,
	"evidence" text,
	"generated_proposal_id" text,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "context_feedback_context_pack_created_idx" ON "context_feedback" ("context_pack_id","created_at","id");--> statement-breakpoint
CREATE INDEX "context_feedback_task_created_idx" ON "context_feedback" ("task_id","created_at","id");--> statement-breakpoint
CREATE INDEX "context_feedback_session_id_idx" ON "context_feedback" ("session_id");--> statement-breakpoint
CREATE INDEX "context_feedback_agent_run_id_idx" ON "context_feedback" ("agent_run_id");--> statement-breakpoint
CREATE INDEX "context_feedback_generated_proposal_idx" ON "context_feedback" ("generated_proposal_id");--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_context_pack_id_context_packs_id_fkey" FOREIGN KEY ("context_pack_id") REFERENCES "context_packs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_agent_run_id_agent_runs_id_fkey" FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_generated_proposal_id_proposals_id_fkey" FOREIGN KEY ("generated_proposal_id") REFERENCES "proposals"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "context_feedback" ADD CONSTRAINT "context_feedback_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;