DROP INDEX "step_attempts_lease_idx";--> statement-breakpoint
DROP INDEX "step_attempts_program_lease_idx";--> statement-breakpoint
DROP INDEX "work_units_lease_idx";--> statement-breakpoint
CREATE INDEX "step_attempts_program_leased_idx" ON "step_attempts" ("created_at") WHERE "deferred_name" IS NOT NULL AND "status" = 'waiting' AND "lease_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "work_units_leased_idx" ON "work_units" ("created_at") WHERE "status" = 'active' AND "lease_id" IS NOT NULL;