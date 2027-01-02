CREATE TABLE "task_evidence" (
	"task_id" text,
	"run_file_id" text,
	"workspace_id" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_evidence_pkey" PRIMARY KEY("task_id","run_file_id")
);--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "status_since" timestamp DEFAULT now();--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "work_kind" text DEFAULT 'empty';--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "work_since" timestamp DEFAULT now();--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reopened_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_since" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_ended_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_before_until" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "online_since" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "problem_resolved_at" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "person_fixable_problem_resolved_at" timestamp;--> statement-breakpoint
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
-- `20261229214352_schedule_version_repo_binding` already adds this column and FK on fresh DBs, while existing master DBs skip that earlier timestamp.
ALTER TABLE "schedule_versions" ADD COLUMN IF NOT EXISTS "repo_binding_id" text;--> statement-breakpoint
CREATE INDEX "runs_workspace_loop_created_idx" ON "runs" ("workspace_id","loop_id","created_at","id") WHERE "parent_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_evidence_run_file_idx" ON "task_evidence" ("run_file_id");--> statement-breakpoint
CREATE INDEX "events_mission_idx" ON "events" ("workspace_id",("correlation_json"->>'missionId'),"sequence") WHERE ("correlation_json"->>'missionId') is not null;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_run_file_id_run_files_id_fkey" FOREIGN KEY ("run_file_id") REFERENCES "run_files"("id") ON DELETE CASCADE;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname IN (
			'schedule_versions_repo_binding_id_repo_bindings_id_fk',
			'schedule_versions_repo_binding_id_repo_bindings_id_fkey'
		)
	) THEN
		ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE RESTRICT;
	END IF;
END $$;--> statement-breakpoint
CREATE TRIGGER "task_evidence_workspace_fence" BEFORE INSERT ON "task_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_work_kind_check" CHECK ("work_kind" IN ('empty', 'open', 'done'));--> statement-breakpoint
-- The defaults above are for new Missions. An older one entered its status at its latest recorded change to it, or at its
-- creation while planned with none recorded.
UPDATE "missions" SET "updated_at" = "missions"."updated_at", "status_since" = CASE
	WHEN "changed"."to" = "missions"."status" THEN "changed"."at"
	WHEN "changed"."to" IS NULL AND "missions"."status" = 'planned' THEN "missions"."created_at"
END, "work_kind" = CASE
	WHEN NOT EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id") THEN 'empty'
	WHEN EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id" AND "tasks"."state_category" NOT IN ('completed', 'canceled', 'duplicate')) THEN 'open'
END, "work_since" = CASE
	WHEN NOT EXISTS (SELECT 1 FROM "tasks" WHERE "tasks"."mission_id" = "missions"."id") THEN greatest("missions"."created_at", (
		SELECT max("history"."occurred_at") FROM "task_history" AS "history"
		WHERE "history"."event" = 'TaskPlanned' AND "history"."payload_json"->>'previousProjectId' = "missions"."id"
	))
END
FROM "missions" AS "mission"
LEFT JOIN LATERAL (
	SELECT "events"."payload_json"->>'to' AS "to", "events"."occurred_at" AS "at" FROM "events"
	WHERE "events"."workspace_id" = "mission"."workspace_id" AND "events"."event_type" = 'mission.status_changed'
		AND "events"."correlation_json"->>'missionId' = "mission"."id"
	ORDER BY "events"."sequence" DESC
	LIMIT 1
) AS "changed" ON true
WHERE "mission"."id" = "missions"."id";
