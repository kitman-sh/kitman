CREATE TABLE "model_profile_revisions" (
	"id" text PRIMARY KEY,
	"profile_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"revision" integer NOT NULL,
	"action" text NOT NULL,
	"harness" text NOT NULL,
	"model" text NOT NULL,
	"effort" text,
	"context_window" integer,
	"restored_from_revision" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_profile_revisions_profile_revision_unique" UNIQUE("profile_id","revision"),
	CONSTRAINT "model_profile_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "model_profile_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'deleted', 'restored')),
	CONSTRAINT "model_profile_revisions_context_window_check" CHECK ("context_window" IS NULL OR "context_window" >= 1),
	CONSTRAINT "model_profile_revisions_effort_check" CHECK ("effort" IS NULL OR "effort" IN ('low', 'medium', 'high', 'xhigh'))
);
--> statement-breakpoint
CREATE TABLE "model_profiles" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"harness" text NOT NULL,
	"model" text NOT NULL,
	"effort" text,
	"context_window" integer,
	"revision" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "model_profiles_owner_name_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","team_id","name"),
	CONSTRAINT "model_profiles_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "model_profiles_context_window_check" CHECK ("context_window" IS NULL OR "context_window" >= 1),
	CONSTRAINT "model_profiles_name_slug_check" CHECK ("name" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
	CONSTRAINT "model_profiles_effort_check" CHECK ("effort" IS NULL OR "effort" IN ('low', 'medium', 'high', 'xhigh'))
);
--> statement-breakpoint
CREATE INDEX "model_profile_revisions_owner_name_idx" ON "model_profile_revisions" ("workspace_id","team_id","name","revision");--> statement-breakpoint
CREATE INDEX "model_profiles_workspace_team_idx" ON "model_profiles" ("workspace_id","team_id");--> statement-breakpoint
ALTER TABLE "model_profile_revisions" ADD CONSTRAINT "model_profile_revisions_profile_id_model_profiles_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "model_profiles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profile_revisions" ADD CONSTRAINT "model_profile_revisions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profile_revisions" ADD CONSTRAINT "model_profile_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profile_revisions" ADD CONSTRAINT "model_profile_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profiles" ADD CONSTRAINT "model_profiles_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profiles" ADD CONSTRAINT "model_profiles_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_profiles" ADD CONSTRAINT "model_profiles_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;