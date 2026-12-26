ALTER TABLE "repo_bindings" ADD COLUMN "deploy_target_runners_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "role" text;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_role_check" CHECK ("role" IN ('deploy'));