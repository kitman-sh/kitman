CREATE TABLE "feedback_drafts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"text" text NOT NULL,
	"run_id" text NOT NULL,
	"sent_feedback_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "feedback_drafts_workspace_idx" ON "feedback_drafts" ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "feedback_drafts_run_idx" ON "feedback_drafts" ("run_id");--> statement-breakpoint
ALTER TABLE "feedback_drafts" ADD CONSTRAINT "feedback_drafts_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feedback_drafts" ADD CONSTRAINT "feedback_drafts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;