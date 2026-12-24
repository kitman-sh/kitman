ALTER TABLE "runners" ADD COLUMN "online_since" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "problem_resolved_at" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "person_fixable_problem_resolved_at" timestamp;