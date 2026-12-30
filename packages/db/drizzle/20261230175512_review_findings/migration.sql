CREATE TABLE "review_findings" (
	"review_lineage" text,
	"finding_id" text,
	"workspace_id" text NOT NULL,
	"review_run_id" text NOT NULL,
	"task_id" text,
	"change_request_id" text,
	"raised_by" text[] NOT NULL,
	"seats" text[] NOT NULL,
	"severity" text NOT NULL,
	"blocking" boolean NOT NULL,
	"fate" text NOT NULL,
	"fate_history_json" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "review_findings_pkey" PRIMARY KEY("review_lineage","finding_id"),
	CONSTRAINT "review_findings_severity_check" CHECK ("severity" IN ('blocker', 'major', 'minor')),
	CONSTRAINT "review_findings_fate_check" CHECK ("fate" IN ('open', 'fixed', 'changed', 'still_there', 'dismissed', 'out_of_scope', 'merged_unfixed', 'abandoned')),
	CONSTRAINT "review_findings_fate_history_array_check" CHECK (jsonb_typeof("fate_history_json") = 'array')
);
--> statement-breakpoint
CREATE INDEX "review_findings_review_run_idx" ON "review_findings" ("review_run_id","finding_id");--> statement-breakpoint
CREATE INDEX "review_findings_change_request_idx" ON "review_findings" ("change_request_id","review_lineage","finding_id");--> statement-breakpoint
CREATE INDEX "review_findings_workspace_lineage_idx" ON "review_findings" ("workspace_id","review_lineage");--> statement-breakpoint
ALTER TABLE "review_findings" ADD CONSTRAINT "review_findings_review_run_id_runs_id_fkey" FOREIGN KEY ("review_run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "review_findings" ADD CONSTRAINT "review_findings_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "review_findings" ADD CONSTRAINT "review_findings_change_request_id_change_requests_id_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE SET NULL;--> statement-breakpoint
CREATE TRIGGER "review_findings_workspace_fence" BEFORE INSERT ON "review_findings" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();