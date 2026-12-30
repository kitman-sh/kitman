ALTER TABLE "runner_sizes" ADD COLUMN "out_of_memory_mib" double precision;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "out_of_memory_json" jsonb;