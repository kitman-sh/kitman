CREATE TABLE "agent_definitions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"kit_source_id" text,
	"agent_slug" text NOT NULL,
	"version" integer NOT NULL,
	"extends_slug" text,
	"fields_json" jsonb NOT NULL,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "agent_definitions_version_check" CHECK ("version" > 0)
);
--> statement-breakpoint
CREATE TABLE "loop_sources" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"kit_source_id" text,
	"loop_slug" text NOT NULL,
	"version" integer NOT NULL,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"imports_json" jsonb DEFAULT '{}' NOT NULL,
	"bundle_digest" text,
	"errors_json" jsonb DEFAULT '[]' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"lease_owner_id" text,
	"lease_runner_replica_id" text,
	"lease_id" text,
	"fencing_token" text,
	"capacity_slot" text,
	"lease_expires_at" timestamp,
	"last_heartbeat_at" timestamp,
	"claim_idempotency_key" text,
	"created_by_user_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_sources_version_check" CHECK ("version" > 0),
	CONSTRAINT "loop_sources_scope_check" CHECK ("kit_source_id" IS NULL OR ("project_id" IS NULL AND "status" = 'published'))
);
--> statement-breakpoint
ALTER TABLE "loop_bundles" ADD COLUMN "shipped" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "loop_layer" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_definitions_scope_version_uidx" ON "agent_definitions" ("workspace_id",coalesce("project_id", ''),coalesce("kit_source_id", ''),"agent_slug","version");--> statement-breakpoint
CREATE UNIQUE INDEX "loop_sources_scope_version_uidx" ON "loop_sources" ("workspace_id",coalesce("project_id", ''),coalesce("kit_source_id", ''),"loop_slug","version");--> statement-breakpoint
CREATE INDEX "loop_sources_checking_idx" ON "loop_sources" ("created_at") WHERE "status" = 'checking';--> statement-breakpoint
ALTER TABLE "agent_definitions" ADD CONSTRAINT "agent_definitions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_sources" ADD CONSTRAINT "loop_sources_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_sources" ADD CONSTRAINT "loop_sources_bundle_digest_loop_bundles_digest_fkey" FOREIGN KEY ("bundle_digest") REFERENCES "loop_bundles"("digest") ON DELETE RESTRICT;