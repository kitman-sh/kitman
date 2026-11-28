CREATE TABLE "team_when_clauses" (
	"team_id" text,
	"workspace_id" text NOT NULL,
	"loop_slug" text,
	"event_type" text,
	"on" boolean NOT NULL,
	"changed_by_user_id" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_when_clauses_pkey" PRIMARY KEY("team_id","loop_slug","event_type")
);--> statement-breakpoint
ALTER TABLE "team_when_clauses" ADD CONSTRAINT "team_when_clauses_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
CREATE INDEX "events_change_request_idx" ON "events" ("workspace_id",("payload_json"->>'changeRequestId'),"event_type","received_at");