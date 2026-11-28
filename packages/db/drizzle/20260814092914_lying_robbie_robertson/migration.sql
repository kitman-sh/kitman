CREATE TABLE "change_request_ownership_transitions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"change_request_id" text NOT NULL,
	"from_task_id" text,
	"to_task_id" text,
	"action" text NOT NULL,
	"previous_revision" integer NOT NULL,
	"association_revision" integer NOT NULL,
	"reason" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "change_request_ownership_transitions_revision_check" CHECK ("previous_revision" > 0 AND "association_revision" = "previous_revision" + 1)
);
--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_change_request_task_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "association_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "association_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
CREATE INDEX "change_request_ownership_transitions_request_created_idx" ON "change_request_ownership_transitions" ("change_request_id","created_at","id");--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_request_project_fkey" FOREIGN KEY ("change_request_id","project_id") REFERENCES "change_requests"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_from_task_project_fkey" FOREIGN KEY ("from_task_id","project_id") REFERENCES "tasks"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_to_task_project_fkey" FOREIGN KEY ("to_task_id","project_id") REFERENCES "tasks"("id","project_id");--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_association_status_check" CHECK ("association_status" IN ('active', 'unlinked', 'conflict'));--> statement-breakpoint
ALTER TABLE "change_requests" ADD CONSTRAINT "change_requests_association_revision_check" CHECK ("association_revision" > 0);