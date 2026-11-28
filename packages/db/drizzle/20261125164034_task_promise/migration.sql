ALTER TABLE "tasks" ADD COLUMN "promise" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "out_of_scope_json" jsonb DEFAULT '[]' NOT NULL;