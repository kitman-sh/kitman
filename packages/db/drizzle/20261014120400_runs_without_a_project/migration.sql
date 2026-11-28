ALTER TABLE "change_request_ownership_transitions" DROP CONSTRAINT "change_request_ownership_transitions_from_task_project_fkey";--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" DROP CONSTRAINT "change_request_ownership_transitions_to_task_project_fkey";--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" DROP CONSTRAINT "agent_launch_snapshots_task_project_fkey";--> statement-breakpoint
ALTER TABLE "change_request_reviews" DROP CONSTRAINT "change_request_reviews_task_project_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" DROP CONSTRAINT "change_requests_task_project_fkey";--> statement-breakpoint
ALTER TABLE "context_feedback" DROP CONSTRAINT "context_feedback_task_project_fkey";--> statement-breakpoint
ALTER TABLE "context_packs" DROP CONSTRAINT "context_packs_task_project_fkey";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_task_project_fkey";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_task_project_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT "step_attempts_task_project_fkey";--> statement-breakpoint
ALTER TABLE "work_sessions" DROP CONSTRAINT "work_sessions_task_project_fkey";--> statement-breakpoint
ALTER TABLE "agent_launch_snapshots" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "context_feedback" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "step_attempt_history" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "step_attempts" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_sessions" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "run_artifacts" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "work_units" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_from_task_fkey" FOREIGN KEY ("from_task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" ADD CONSTRAINT "change_request_ownership_transitions_to_task_fkey" FOREIGN KEY ("to_task_id") REFERENCES "tasks"("id");--> statement-breakpoint
ALTER TABLE "task_dependencies" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_dependencies" ALTER COLUMN "blocking_project_id" DROP NOT NULL;