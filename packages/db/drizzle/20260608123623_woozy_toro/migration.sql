CREATE TABLE "decisions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"decision" text NOT NULL,
	"rationale" text NOT NULL,
	"alternatives_json" jsonb DEFAULT '[]' NOT NULL,
	"consequences_json" jsonb DEFAULT '[]' NOT NULL,
	"source_proposal_id" text,
	"source_task_id" text,
	"supersedes_decision_id" text,
	"approved_by_actor_type" text NOT NULL,
	"approved_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "decisions_workspace_status_created_idx" ON "decisions" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "decisions_scope_status_idx" ON "decisions" ("scope_type","scope_id","status");--> statement-breakpoint
CREATE INDEX "decisions_source_proposal_id_idx" ON "decisions" ("source_proposal_id");--> statement-breakpoint
CREATE INDEX "decisions_source_task_id_idx" ON "decisions" ("source_task_id");--> statement-breakpoint
CREATE INDEX "decisions_supersedes_decision_id_idx" ON "decisions" ("supersedes_decision_id");--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_source_proposal_id_proposals_id_fkey" FOREIGN KEY ("source_proposal_id") REFERENCES "proposals"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_source_task_id_tasks_id_fkey" FOREIGN KEY ("source_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_supersedes_decision_id_fkey" FOREIGN KEY ("supersedes_decision_id") REFERENCES "decisions"("id") ON DELETE SET NULL;