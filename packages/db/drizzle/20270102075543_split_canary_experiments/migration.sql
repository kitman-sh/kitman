ALTER TABLE "experiment_assignments" ADD COLUMN "step_index" integer;--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD COLUMN "vetoed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "shares_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "steps_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "current_step_index" integer;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "guardrails_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD COLUMN "veto_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "shares_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "steps_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "current_step_index" integer;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "guardrails_json" jsonb;--> statement-breakpoint
ALTER TABLE "experiments" ADD COLUMN "veto_json" jsonb;--> statement-breakpoint
CREATE INDEX "experiment_assignments_experiment_step_idx" ON "experiment_assignments" ("experiment_id","step_index");--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD CONSTRAINT "experiment_assignments_step_index_check" CHECK ("step_index" IS NULL OR "step_index" >= 0);--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD CONSTRAINT "experiment_revisions_current_step_index_check" CHECK ("current_step_index" IS NULL OR "current_step_index" >= 0);--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_current_step_index_check" CHECK ("current_step_index" IS NULL OR "current_step_index" >= 0);--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_guardrails_array_check" CHECK ("guardrails_json" IS NULL OR (jsonb_typeof("guardrails_json") = 'array' AND jsonb_array_length("guardrails_json") >= 1));--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_steps_array_check" CHECK ("steps_json" IS NULL OR (jsonb_typeof("steps_json") = 'array' AND jsonb_array_length("steps_json") >= 1));--> statement-breakpoint
ALTER TABLE "experiment_revisions" DROP CONSTRAINT "experiment_revisions_action_check", ADD CONSTRAINT "experiment_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'started', 'advanced', 'vetoed', 'stopped', 'concluded', 'deleted'));