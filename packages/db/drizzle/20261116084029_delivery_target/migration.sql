CREATE TABLE "workspace_delivery_settings" (
	"workspace_id" text PRIMARY KEY,
	"delivery_target" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_delivery_settings_delivery_target_check" CHECK ("delivery_target" IN ('default_branch', 'epic_branch'))
);--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "delivery_target" text;--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD COLUMN "delivery_target" text;--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ALTER COLUMN "isolated_child_branch_template" SET DEFAULT 'feature/{epicTaskKey}-{taskKey}';--> statement-breakpoint
UPDATE "team_delivery_settings" SET "isolated_child_branch_template" = 'feature/{epicTaskKey}-{taskKey}' WHERE "isolated_child_branch_template" = 'feature/{epicTaskKey}/{taskKey}';--> statement-breakpoint
ALTER TABLE "workspace_delivery_settings" ADD CONSTRAINT "workspace_delivery_settings_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_delivery_target_check" CHECK ("delivery_target" IN ('default_branch', 'epic_branch'));--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_delivery_target_check" CHECK ("delivery_target" IN ('default_branch', 'epic_branch'));