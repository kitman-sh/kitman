CREATE TABLE "runner_embedder_reports" (
	"id" text PRIMARY KEY,
	"replica_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"space_key" text NOT NULL,
	"model" text NOT NULL,
	"revision" text NOT NULL,
	"dimensions" integer NOT NULL,
	"max_inputs" integer NOT NULL,
	"route_kind" text NOT NULL,
	"route_host" text NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"reported_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_embedder_spaces" (
	"workspace_id" text,
	"space_key" text,
	"model" text NOT NULL,
	"revision" text NOT NULL,
	"dimensions" integer NOT NULL,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	CONSTRAINT "workspace_embedder_spaces_pkey" PRIMARY KEY("workspace_id","space_key")
);
--> statement-breakpoint
CREATE INDEX "runner_embedder_reports_replica_id_idx" ON "runner_embedder_reports" ("replica_id");--> statement-breakpoint
CREATE INDEX "runner_embedder_reports_workspace_id_idx" ON "runner_embedder_reports" ("workspace_id");--> statement-breakpoint
CREATE INDEX "runner_embedder_reports_space_key_idx" ON "runner_embedder_reports" ("space_key");--> statement-breakpoint
ALTER TABLE "runner_embedder_reports" ADD CONSTRAINT "runner_embedder_reports_replica_id_runner_replicas_id_fkey" FOREIGN KEY ("replica_id") REFERENCES "runner_replicas"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_embedder_reports" ADD CONSTRAINT "runner_embedder_reports_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_embedder_spaces" ADD CONSTRAINT "workspace_embedder_spaces_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;