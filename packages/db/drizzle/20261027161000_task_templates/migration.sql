CREATE TABLE "task_templates" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"type_id" text,
	"loop" text,
	"body" text DEFAULT '' NOT NULL,
	"acceptance_criteria_json" jsonb DEFAULT '[]' NOT NULL,
	"label_ids_json" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_templates_name_check" CHECK (char_length("name") BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE INDEX "task_templates_workspace_idx" ON "task_templates" ("workspace_id");--> statement-breakpoint
ALTER TABLE "task_templates" ADD CONSTRAINT "task_templates_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_templates" ADD CONSTRAINT "task_templates_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_templates" ADD CONSTRAINT "task_templates_type_id_task_types_id_fkey" FOREIGN KEY ("type_id") REFERENCES "task_types"("id") ON DELETE SET NULL;