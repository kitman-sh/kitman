ALTER TABLE "decisions" ADD COLUMN "no_pm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "scope_json" jsonb;