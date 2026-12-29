CREATE TABLE "task_evidence" (
	"task_id" text,
	"run_file_id" text,
	"workspace_id" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_evidence_pkey" PRIMARY KEY("task_id","run_file_id")
);--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reopened_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_since" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_ended_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_before_until" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "online_since" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "problem_resolved_at" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "person_fixable_problem_resolved_at" timestamp;--> statement-breakpoint
CREATE INDEX "events_mission_idx" ON "events" ("workspace_id",("correlation_json"->>'missionId'),"sequence") WHERE ("correlation_json"->>'missionId') IS NOT NULL;--> statement-breakpoint
UPDATE "notifications" SET "resolved_at" = now() AT TIME ZONE 'UTC'
WHERE "kind" = 'runner_problem' AND "resolved_at" IS NULL
	AND split_part("cause", ':', 1) IN ('host_overloaded', 'memory_pressure');--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "reach_changed_at" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "display_since" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "display_since_kind" text;--> statement-breakpoint
-- As `ownDisplayKind` in packages/application/src/run-display-record.ts reads it. `display_since` stays null: when each
-- Run entered its kind is unknown, but its next change is not.
UPDATE "runs" SET "display_since_kind" = CASE
  WHEN "runs"."status" = 'completed' THEN 'succeeded'
  WHEN "runs"."status" = 'canceled' THEN 'stopped'
  WHEN "runs"."status" IN ('failed', 'expired') THEN 'failed'
  WHEN "runs"."paused_at" IS NOT NULL THEN 'paused'
  WHEN EXISTS (SELECT 1 FROM "questions" WHERE "questions"."run_id" = "runs"."id" AND "questions"."status" = 'open') THEN 'needs_you'
  WHEN "runs"."status" = 'pending' OR ("runs"."status" = 'running' AND NOT coalesce((
    SELECT "claimed_unit"."status" IN ('suspended', 'completed', 'failed')
      OR ("claimed_unit"."status" = 'active' AND "claimed_unit"."lease_id" IS NOT NULL)
    FROM "work_units" AS "claimed_unit"
    WHERE "claimed_unit"."run_id" = "runs"."id" AND "claimed_unit"."kind" = 'orchestration' AND "claimed_unit"."lease_attempt" > 0
    ORDER BY "claimed_unit"."created_at" DESC, "claimed_unit"."id" DESC
    LIMIT 1
  ), false)) THEN 'queued'
  ELSE 'running'
END;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "waited_on_children_at" timestamp;--> statement-breakpoint
ALTER TABLE "step_attempts" ADD COLUMN "capture_json" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "category_since" timestamp;--> statement-breakpoint
-- The latest move that may have changed the category; one whose categories cannot be told leaves the time unknown.
UPDATE "tasks" SET "category_since" = "moved"."since"
FROM (
	SELECT DISTINCT ON ("task_id") "task_id", CASE WHEN "from_category" <> "to_category" THEN "occurred_at" END AS "since"
	FROM (
		SELECT "history"."task_id", "history"."sequence", "history"."occurred_at",
			coalesce("history"."payload_json"->>'fromCategory', "from_state"."category") AS "from_category",
			coalesce("history"."payload_json"->>'toCategory', "to_state"."category") AS "to_category"
		FROM "task_history" AS "history"
		LEFT JOIN "workflow_states" AS "from_state" ON "from_state"."id" = "history"."payload_json"->>'fromStateId'
		LEFT JOIN "workflow_states" AS "to_state" ON "to_state"."id" = "history"."payload_json"->>'toStateId'
		WHERE "history"."event" IN ('TaskStateChanged', 'TaskMovedTeam')
	) AS "moves"
	WHERE ("from_category" <> "to_category") IS NOT FALSE
	ORDER BY "task_id", "sequence" DESC
) AS "moved"
WHERE "moved"."task_id" = "tasks"."id" AND "moved"."since" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "skipped_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "surfaces_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "surfaces_read_json" jsonb;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "avatar_url" text;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "runner_reach_changed_at" timestamp;--> statement-breakpoint
CREATE INDEX "runs_workspace_loop_created_idx" ON "runs" ("workspace_id","loop_id","created_at","id") WHERE "parent_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_evidence_run_file_idx" ON "task_evidence" ("run_file_id");--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_run_file_id_run_files_id_fkey" FOREIGN KEY ("run_file_id") REFERENCES "run_files"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "task_evidence_workspace_fence" BEFORE INSERT ON "task_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();