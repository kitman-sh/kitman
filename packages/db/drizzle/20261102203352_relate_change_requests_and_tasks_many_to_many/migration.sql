CREATE TABLE "change_request_tasks" (
	"change_request_id" text,
	"task_id" text,
	"workspace_id" text NOT NULL,
	"linked_by_actor_type" text NOT NULL,
	"linked_by_actor_id" text NOT NULL,
	"unlinked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "change_request_tasks_pkey" PRIMARY KEY("change_request_id","task_id")
);
--> statement-breakpoint
-- Each ChangeRequest's owner becomes its first linked Task; an unlinked owner stays as a suppressed link.
INSERT INTO "change_request_tasks" ("change_request_id", "task_id", "workspace_id", "linked_by_actor_type", "linked_by_actor_id", "unlinked_at", "created_at", "updated_at")
SELECT "id", "task_id", "workspace_id", "created_by_actor_type", "created_by_actor_id",
  CASE WHEN "association_status" = 'unlinked' THEN "updated_at" END, "created_at", "updated_at"
FROM "change_requests";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_session_task_fkey";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_step_attempt_task_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_step_attempt_task_fkey";--> statement-breakpoint
DROP TABLE "change_request_association_conflicts";--> statement-breakpoint
DROP TABLE "change_request_ownership_transitions";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_association_status_check";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_association_revision_check";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_role_check";--> statement-breakpoint
DROP INDEX "change_request_reviews_task_created_idx";--> statement-breakpoint
DROP INDEX "change_requests_task_status_created_idx";--> statement-breakpoint
DROP INDEX "change_requests_id_task_id_uidx";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP COLUMN "task_id";--> statement-breakpoint
ALTER TABLE "change_requests" DROP COLUMN "task_id";--> statement-breakpoint
ALTER TABLE "change_requests" DROP COLUMN "role";--> statement-breakpoint
ALTER TABLE "change_requests" DROP COLUMN "association_status";--> statement-breakpoint
ALTER TABLE "change_requests" DROP COLUMN "association_revision";--> statement-breakpoint
CREATE INDEX "change_request_tasks_task_idx" ON "change_request_tasks" ("task_id","change_request_id");--> statement-breakpoint
ALTER TABLE "change_request_tasks" ADD CONSTRAINT "change_request_tasks_change_request_id_change_requests_id_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_tasks" ADD CONSTRAINT "change_request_tasks_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;