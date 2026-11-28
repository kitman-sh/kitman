CREATE TABLE "cited_proposals" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"source_run_id" text NOT NULL,
	"step" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"citations_json" jsonb NOT NULL,
	"created_at" timestamp NOT NULL,
	CONSTRAINT "cited_proposals_subject_kind_check" CHECK ("subject_kind" IN ('memory','proposal'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cited_proposals_run_step_uidx" ON "cited_proposals" ("source_run_id","step");--> statement-breakpoint
CREATE UNIQUE INDEX "cited_proposals_subject_uidx" ON "cited_proposals" ("subject_kind","subject_id");--> statement-breakpoint
CREATE INDEX "cited_proposals_workspace_idx" ON "cited_proposals" ("workspace_id");