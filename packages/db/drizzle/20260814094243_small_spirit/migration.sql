CREATE TABLE "change_request_association_conflicts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"provider" text NOT NULL,
	"host" text NOT NULL,
	"owner" text NOT NULL,
	"repository_name" text NOT NULL,
	"provider_repository_id" text NOT NULL,
	"external_id" text NOT NULL,
	"url" text NOT NULL,
	"candidate_task_ids_json" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"resolved_at" timestamp,
	CONSTRAINT "change_request_association_conflicts_status_check" CHECK ("status" IN ('open', 'resolved'))
);
--> statement-breakpoint
CREATE INDEX "change_request_association_conflicts_workspace_status_idx" ON "change_request_association_conflicts" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "change_request_association_conflicts_open_identity_uidx" ON "change_request_association_conflicts" ("workspace_id","provider","host","provider_repository_id","external_id") WHERE "status" = 'open';