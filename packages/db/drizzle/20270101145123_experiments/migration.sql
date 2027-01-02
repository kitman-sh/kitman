CREATE TABLE "experiment_assignments" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"unit" text NOT NULL,
	"unit_key" text NOT NULL,
	"arm" text NOT NULL,
	"pinned_profiles_json" jsonb DEFAULT '[]' NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_assignments_experiment_unit_key_unique" UNIQUE("experiment_id","unit_key"),
	CONSTRAINT "experiment_assignments_unit_check" CHECK ("unit" IN ('step', 'run', 'task')),
	CONSTRAINT "experiment_assignments_pinned_profiles_array_check" CHECK (jsonb_typeof("pinned_profiles_json") = 'array')
);
--> statement-breakpoint
CREATE TABLE "experiment_revisions" (
	"id" text PRIMARY KEY,
	"experiment_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"revision" integer NOT NULL,
	"action" text NOT NULL,
	"name" text NOT NULL,
	"match_json" jsonb NOT NULL,
	"arms_json" jsonb NOT NULL,
	"baseline" text NOT NULL,
	"design" text NOT NULL,
	"unit" text NOT NULL,
	"measure_json" jsonb NOT NULL,
	"error_rate" double precision NOT NULL,
	"stop" text NOT NULL,
	"status" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "experiment_revisions_experiment_revision_unique" UNIQUE("experiment_id","revision"),
	CONSTRAINT "experiment_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "experiment_revisions_error_rate_check" CHECK ("error_rate" > 0 AND "error_rate" < 1),
	CONSTRAINT "experiment_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'started', 'stopped', 'concluded', 'deleted')),
	CONSTRAINT "experiment_revisions_design_check" CHECK ("design" IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')),
	CONSTRAINT "experiment_revisions_unit_check" CHECK ("unit" IN ('step', 'run', 'task')),
	CONSTRAINT "experiment_revisions_status_check" CHECK ("status" IN ('draft', 'running', 'stopped', 'concluded')),
	CONSTRAINT "experiment_revisions_stop_check" CHECK ("stop" = 'auto'),
	CONSTRAINT "experiment_revisions_arms_array_check" CHECK (jsonb_typeof("arms_json") = 'array' AND jsonb_array_length("arms_json") >= 2)
);
--> statement-breakpoint
CREATE TABLE "experiments" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"match_json" jsonb NOT NULL,
	"arms_json" jsonb NOT NULL,
	"baseline" text NOT NULL,
	"design" text NOT NULL,
	"unit" text NOT NULL,
	"measure_json" jsonb NOT NULL,
	"error_rate" double precision NOT NULL,
	"stop" text DEFAULT 'auto' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"revision" integer NOT NULL,
	"started_at" timestamp with time zone,
	"stopped_at" timestamp with time zone,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "experiments_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "experiments_error_rate_check" CHECK ("error_rate" > 0 AND "error_rate" < 1),
	CONSTRAINT "experiments_design_check" CHECK ("design" IN ('replay', 'paired', 'shadow', 'split', 'canary', 'bandit')),
	CONSTRAINT "experiments_unit_check" CHECK ("unit" IN ('step', 'run', 'task')),
	CONSTRAINT "experiments_status_check" CHECK ("status" IN ('draft', 'running', 'stopped', 'concluded')),
	CONSTRAINT "experiments_stop_check" CHECK ("stop" = 'auto'),
	CONSTRAINT "experiments_arms_array_check" CHECK (jsonb_typeof("arms_json") = 'array' AND jsonb_array_length("arms_json") >= 2)
);
--> statement-breakpoint
CREATE INDEX "experiment_assignments_workspace_idx" ON "experiment_assignments" ("workspace_id");--> statement-breakpoint
CREATE INDEX "experiment_revisions_owner_experiment_idx" ON "experiment_revisions" ("workspace_id","team_id","experiment_id","revision");--> statement-breakpoint
CREATE UNIQUE INDEX "experiments_id_workspace_uidx" ON "experiments" ("id","workspace_id");--> statement-breakpoint
CREATE INDEX "experiments_workspace_team_status_idx" ON "experiments" ("workspace_id","team_id","status");--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD CONSTRAINT "experiment_assignments_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD CONSTRAINT "experiment_assignments_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD CONSTRAINT "experiment_assignments_experiment_workspace_fkey" FOREIGN KEY ("experiment_id","workspace_id") REFERENCES "experiments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_assignments" ADD CONSTRAINT "experiment_assignments_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD CONSTRAINT "experiment_revisions_experiment_id_experiments_id_fkey" FOREIGN KEY ("experiment_id") REFERENCES "experiments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD CONSTRAINT "experiment_revisions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD CONSTRAINT "experiment_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiment_revisions" ADD CONSTRAINT "experiment_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;