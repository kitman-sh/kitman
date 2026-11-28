CREATE TABLE "agent_runners" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"agent_identity_id" text NOT NULL,
	"credential_host_id" text,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"health_status" text DEFAULT 'unknown' NOT NULL,
	"capabilities_json" jsonb NOT NULL,
	"labels_json" jsonb DEFAULT '[]' NOT NULL,
	"last_heartbeat_at" timestamp,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_runners_workspace_id_idx" ON "agent_runners" ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_runners_agent_identity_id_idx" ON "agent_runners" ("agent_identity_id");--> statement-breakpoint
CREATE INDEX "agent_runners_credential_host_id_idx" ON "agent_runners" ("credential_host_id");--> statement-breakpoint
CREATE INDEX "agent_runners_status_health_heartbeat_idx" ON "agent_runners" ("status","health_status","last_heartbeat_at");--> statement-breakpoint
ALTER TABLE "agent_runners" ADD CONSTRAINT "agent_runners_agent_identity_id_agents_id_fkey" FOREIGN KEY ("agent_identity_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "agent_runners" ADD CONSTRAINT "agent_runners_credential_host_id_agent_hosts_id_fkey" FOREIGN KEY ("credential_host_id") REFERENCES "agent_hosts"("id") ON DELETE SET NULL;