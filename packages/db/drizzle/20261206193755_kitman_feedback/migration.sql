CREATE TABLE "kitman_feedback" (
	"id" text PRIMARY KEY,
	"submission_id" text NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"sender_workspace_id" text NOT NULL,
	"sender_type" text NOT NULL,
	"sender_id" text NOT NULL,
	"sender_run_id" text,
	"task_id" text,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kitman_feedback_kind_check" CHECK ("kind" IN ('bug', 'idea')),
	CONSTRAINT "kitman_feedback_sender_type_check" CHECK ("sender_type" IN ('person', 'agent')),
	CONSTRAINT "kitman_feedback_status_check" CHECK ("status" IN ('received'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "kitman_feedback_submission_id_unique" ON "kitman_feedback" ("submission_id");