CREATE TABLE "initiatives" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"owner_id" text,
	"status" text NOT NULL,
	"target_date" date,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "initiatives_name_check" CHECK (char_length("name") BETWEEN 1 AND 120),
	CONSTRAINT "initiatives_status_check" CHECK ("status" IN ('planned', 'active', 'paused', 'completed', 'canceled'))
);
--> statement-breakpoint
CREATE TABLE "milestones" (
	"id" text PRIMARY KEY,
	"initiative_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer NOT NULL,
	"target_date" date,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "milestones_name_check" CHECK (char_length("name") BETWEEN 1 AND 120)
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "initiative_id" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "milestone_id" text;--> statement-breakpoint
CREATE INDEX "initiatives_workspace_idx" ON "initiatives" ("workspace_id");--> statement-breakpoint
CREATE INDEX "milestones_initiative_position_idx" ON "milestones" ("initiative_id","position");--> statement-breakpoint
CREATE INDEX "tasks_initiative_milestone_idx" ON "tasks" ("initiative_id","milestone_id");--> statement-breakpoint
ALTER TABLE "initiatives" ADD CONSTRAINT "initiatives_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiatives" ADD CONSTRAINT "initiatives_owner_id_users_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "milestones" ADD CONSTRAINT "milestones_initiative_id_initiatives_id_fkey" FOREIGN KEY ("initiative_id") REFERENCES "initiatives"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_initiative_id_initiatives_id_fkey" FOREIGN KEY ("initiative_id") REFERENCES "initiatives"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_milestone_id_milestones_id_fkey" FOREIGN KEY ("milestone_id") REFERENCES "milestones"("id") ON DELETE SET NULL;