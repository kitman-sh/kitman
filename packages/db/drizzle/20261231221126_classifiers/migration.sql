CREATE TABLE "classifier_revisions" (
	"id" text PRIMARY KEY,
	"classifier_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"revision" integer NOT NULL,
	"action" text NOT NULL,
	"description" text NOT NULL,
	"cardinality" text NOT NULL,
	"tags_json" jsonb NOT NULL,
	"stages_json" jsonb NOT NULL,
	"restored_from_revision" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "classifier_revisions_classifier_revision_unique" UNIQUE("classifier_id","revision"),
	CONSTRAINT "classifier_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "classifier_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'deleted', 'restored')),
	CONSTRAINT "classifier_revisions_cardinality_check" CHECK ("cardinality" IN ('one', 'many'))
);
--> statement-breakpoint
CREATE TABLE "classifiers" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"description" text NOT NULL,
	"cardinality" text NOT NULL,
	"tags_json" jsonb NOT NULL,
	"stages_json" jsonb NOT NULL,
	"revision" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "classifiers_owner_name_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","team_id","name"),
	CONSTRAINT "classifiers_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "classifiers_name_slug_check" CHECK ("name" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
	CONSTRAINT "classifiers_cardinality_check" CHECK ("cardinality" IN ('one', 'many'))
);
--> statement-breakpoint
CREATE INDEX "classifier_revisions_owner_name_idx" ON "classifier_revisions" ("workspace_id","team_id","name","revision");--> statement-breakpoint
CREATE INDEX "classifiers_workspace_team_idx" ON "classifiers" ("workspace_id","team_id");--> statement-breakpoint
ALTER TABLE "classifier_revisions" ADD CONSTRAINT "classifier_revisions_classifier_id_classifiers_id_fkey" FOREIGN KEY ("classifier_id") REFERENCES "classifiers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifier_revisions" ADD CONSTRAINT "classifier_revisions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifier_revisions" ADD CONSTRAINT "classifier_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifier_revisions" ADD CONSTRAINT "classifier_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifiers" ADD CONSTRAINT "classifiers_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifiers" ADD CONSTRAINT "classifiers_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifiers" ADD CONSTRAINT "classifiers_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;