ALTER TABLE "questions" ADD COLUMN "network_host_reason" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "network_host_proposal_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "profile_change_json" jsonb;