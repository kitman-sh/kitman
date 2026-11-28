CREATE TABLE "agent_run_commands" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"agent_run_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payload_json" jsonb DEFAULT '{}' NOT NULL,
	"result_json" jsonb DEFAULT '{}' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp,
	"completed_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"session_id" text,
	"agent_identity_id" text,
	"runtime_kind" text NOT NULL,
	"runtime_label" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"lease_owner_id" text,
	"lease_expires_at" timestamp,
	"last_heartbeat_at" timestamp,
	"runtime_metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"model_metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "live_events" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"work_item_id" text,
	"session_id" text,
	"agent_run_id" text,
	"agent_identity_id" text,
	"memory_id" text,
	"context_pack_id" text,
	"type" text NOT NULL,
	"source" text NOT NULL,
	"subject" text,
	"data_json" jsonb DEFAULT '{}' NOT NULL,
	"actor_type" text,
	"actor_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_run_commands_agent_run_status_created_idx" ON "agent_run_commands" ("agent_run_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "agent_run_commands_work_item_status_idx" ON "agent_run_commands" ("work_item_id","status");--> statement-breakpoint
CREATE INDEX "agent_run_commands_created_by_actor_idx" ON "agent_run_commands" ("created_by_actor_type","created_by_actor_id");--> statement-breakpoint
CREATE INDEX "agent_run_commands_kind_idx" ON "agent_run_commands" ("kind");--> statement-breakpoint
CREATE INDEX "agent_runs_work_item_status_idx" ON "agent_runs" ("work_item_id","status");--> statement-breakpoint
CREATE INDEX "agent_runs_agent_identity_status_idx" ON "agent_runs" ("agent_identity_id","status");--> statement-breakpoint
CREATE INDEX "agent_runs_lease_expires_idx" ON "agent_runs" ("lease_expires_at");--> statement-breakpoint
CREATE INDEX "agent_runs_session_id_idx" ON "agent_runs" ("session_id");--> statement-breakpoint
CREATE INDEX "agent_runs_project_id_idx" ON "agent_runs" ("project_id");--> statement-breakpoint
CREATE INDEX "live_events_workspace_created_idx" ON "live_events" ("workspace_id","created_at","id");--> statement-breakpoint
CREATE INDEX "live_events_project_created_idx" ON "live_events" ("project_id","created_at","id");--> statement-breakpoint
CREATE INDEX "live_events_work_item_created_idx" ON "live_events" ("work_item_id","created_at","id");--> statement-breakpoint
CREATE INDEX "live_events_session_created_idx" ON "live_events" ("session_id","created_at","id");--> statement-breakpoint
CREATE INDEX "live_events_agent_run_created_idx" ON "live_events" ("agent_run_id","created_at","id");--> statement-breakpoint
CREATE INDEX "live_events_type_created_idx" ON "live_events" ("type","created_at","id");--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_agent_run_id_agent_runs_id_fkey" FOREIGN KEY ("agent_run_id") REFERENCES "agent_runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_run_commands" ADD CONSTRAINT "agent_run_commands_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;
