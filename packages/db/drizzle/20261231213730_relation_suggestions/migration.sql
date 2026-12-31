CREATE TABLE "relation_suggestions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"task_id" text NOT NULL,
	"candidate_task_id" text NOT NULL,
	"source" text NOT NULL,
	"run_id" text,
	"step" text,
	"verdict" text,
	"reason" text,
	"state" text DEFAULT 'open' NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "relation_suggestions_not_self_check" CHECK ("task_id" <> "candidate_task_id"),
	CONSTRAINT "relation_suggestions_source_check" CHECK ("source" IN ('similar', 'run')),
	CONSTRAINT "relation_suggestions_verdict_check" CHECK ("verdict" IS NULL OR "verdict" IN ('duplicate_of', 'related', 'distinct')),
	CONSTRAINT "relation_suggestions_state_check" CHECK ("state" IN ('open', 'accepted', 'dismissed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "relation_suggestions_task_candidate_uidx" ON "relation_suggestions" ("task_id","candidate_task_id");--> statement-breakpoint
CREATE INDEX "relation_suggestions_task_state_idx" ON "relation_suggestions" ("task_id","state");--> statement-breakpoint
CREATE INDEX "relation_suggestions_candidate_idx" ON "relation_suggestions" ("candidate_task_id");--> statement-breakpoint
CREATE INDEX "relation_suggestions_workspace_idx" ON "relation_suggestions" ("workspace_id");--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD CONSTRAINT "relation_suggestions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD CONSTRAINT "relation_suggestions_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD CONSTRAINT "relation_suggestions_candidate_task_id_tasks_id_fkey" FOREIGN KEY ("candidate_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD CONSTRAINT "relation_suggestions_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;