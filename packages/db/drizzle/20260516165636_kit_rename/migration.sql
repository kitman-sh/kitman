CREATE TABLE "kits" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"kind" text DEFAULT 'technology' NOT NULL,
	"description" text,
	"content_markdown" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"agent_instructions" text,
	"do_not_do" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_kits" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"kit_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "kits" (
	"id",
	"workspace_id",
	"name",
	"slug",
	"kind",
	"description",
	"content_markdown",
	"metadata_json",
	"agent_instructions",
	"do_not_do",
	"created_at",
	"updated_at"
)
SELECT
	"id",
	"workspace_id",
	"name",
	"slug",
	'technology',
	"description",
	COALESCE(NULLIF(trim(concat_ws(E'\n\n',
		NULLIF("description", ''),
		CASE WHEN "technologies_json" <> '{}'::jsonb THEN 'Technologies' || E'\n' || "technologies_json"::text END,
		CASE WHEN NULLIF("architecture_notes", '') IS NOT NULL THEN 'Architecture Notes' || E'\n' || "architecture_notes" END,
		CASE WHEN NULLIF("coding_conventions", '') IS NOT NULL THEN 'Coding Conventions' || E'\n' || "coding_conventions" END,
		CASE WHEN NULLIF("testing_conventions", '') IS NOT NULL THEN 'Testing Conventions' || E'\n' || "testing_conventions" END,
		CASE WHEN NULLIF("deployment_notes", '') IS NOT NULL THEN 'Deployment Notes' || E'\n' || "deployment_notes" END
	)), ''), "name"),
	jsonb_strip_nulls(jsonb_build_object(
		'migratedFrom', 'stack',
		'technologies', "technologies_json",
		'architectureNotes', "architecture_notes",
		'codingConventions', "coding_conventions",
		'testingConventions', "testing_conventions",
		'deploymentNotes', "deployment_notes"
	)),
	"agent_instructions",
	"do_not_do",
	"created_at",
	"updated_at"
FROM "stacks";--> statement-breakpoint
INSERT INTO "project_kits" (
	"id",
	"project_id",
	"kit_id",
	"created_at"
)
SELECT
	"id",
	"project_id",
	"stack_id",
	"created_at"
FROM "project_stacks";--> statement-breakpoint
ALTER TABLE "project_stacks" DROP CONSTRAINT "project_stacks_stack_id_stacks_id_fkey";--> statement-breakpoint
DROP TABLE "project_stacks";--> statement-breakpoint
DROP TABLE "stacks";--> statement-breakpoint
CREATE INDEX "kits_workspace_id_idx" ON "kits" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "kits_workspace_slug_uidx" ON "kits" ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "project_kits_kit_id_idx" ON "project_kits" ("kit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_kits_project_kit_uidx" ON "project_kits" ("project_id","kit_id");--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_kit_id_kits_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE CASCADE;
