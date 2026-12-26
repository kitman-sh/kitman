ALTER TABLE "deploys" ADD COLUMN "script_tag" text;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "released_json" jsonb;