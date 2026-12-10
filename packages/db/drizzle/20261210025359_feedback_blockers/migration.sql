CREATE TABLE "feedback_blockers" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"feedback_id" text,
	"draft_id" text,
	"mission_id" text NOT NULL,
	"blocker_task_id" text NOT NULL,
	"linked_by" text NOT NULL,
	"fixed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_blockers_one_target_check" CHECK (("feedback_id" IS NULL) <> ("draft_id" IS NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_blockers_feedback_task_unique" ON "feedback_blockers" ("feedback_id","blocker_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_blockers_draft_task_unique" ON "feedback_blockers" ("draft_id","blocker_task_id");--> statement-breakpoint
CREATE INDEX "feedback_blockers_task_idx" ON "feedback_blockers" ("blocker_task_id");--> statement-breakpoint
ALTER TABLE "feedback_blockers" ADD CONSTRAINT "feedback_blockers_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feedback_blockers" ADD CONSTRAINT "feedback_blockers_feedback_id_kitman_feedback_id_fkey" FOREIGN KEY ("feedback_id") REFERENCES "kitman_feedback"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feedback_blockers" ADD CONSTRAINT "feedback_blockers_draft_id_feedback_drafts_id_fkey" FOREIGN KEY ("draft_id") REFERENCES "feedback_drafts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feedback_blockers" ADD CONSTRAINT "feedback_blockers_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "feedback_blockers" ADD CONSTRAINT "feedback_blockers_blocker_task_id_tasks_id_fkey" FOREIGN KEY ("blocker_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;