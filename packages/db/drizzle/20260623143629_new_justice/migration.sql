CREATE TABLE "agent_sync_profiles" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"default" boolean DEFAULT false NOT NULL,
	"harnesses_json" jsonb DEFAULT '[]' NOT NULL,
	"sources_json" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_agent_preferences" (
	"user_id" text PRIMARY KEY,
	"default_harness" text,
	"per_harness_kit_activations_json" jsonb DEFAULT '[]' NOT NULL,
	"model_preferences_json" jsonb DEFAULT '[]' NOT NULL,
	"provider_auth_refs_json" jsonb DEFAULT '[]' NOT NULL,
	"ui_json" jsonb DEFAULT '{}' NOT NULL,
	"agent_environment_json" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_sync_profiles_user_id_idx" ON "agent_sync_profiles" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_sync_profiles_user_name_uidx" ON "agent_sync_profiles" ("user_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_sync_profiles_user_default_uidx" ON "agent_sync_profiles" ("user_id") WHERE "default" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "projects_id_workspace_id_uidx" ON "projects" ("id","workspace_id");
