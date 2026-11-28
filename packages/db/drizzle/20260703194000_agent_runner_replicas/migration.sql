CREATE TABLE "agent_runner_replicas" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "agent_runner_id" text NOT NULL,
  "name" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "health_status" text DEFAULT 'unknown' NOT NULL,
  "drain_state" text DEFAULT 'accepting' NOT NULL,
  "capacity_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "cache_hints_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "placement_json" jsonb DEFAULT NULL,
  "telemetry_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "last_heartbeat_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);

ALTER TABLE "agent_runner_replicas"
  ADD CONSTRAINT "agent_runner_replicas_agent_runner_id_agent_runners_id_fk"
  FOREIGN KEY ("agent_runner_id") REFERENCES "public"."agent_runners"("id")
  ON DELETE cascade ON UPDATE no action;

CREATE INDEX "agent_runner_replicas_workspace_id_idx" ON "agent_runner_replicas" USING btree ("workspace_id");
CREATE INDEX "agent_runner_replicas_runner_id_idx" ON "agent_runner_replicas" USING btree ("agent_runner_id");
CREATE INDEX "agent_runner_replicas_status_health_heartbeat_idx" ON "agent_runner_replicas" USING btree ("status","health_status","last_heartbeat_at");
CREATE UNIQUE INDEX "agent_runner_replicas_runner_name_uidx" ON "agent_runner_replicas" USING btree ("agent_runner_id","name");
