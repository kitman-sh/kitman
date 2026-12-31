CREATE TABLE "question_messages" (
	"id" text PRIMARY KEY,
	"question_id" text NOT NULL,
	"sequence" integer NOT NULL,
	"user_id" text,
	"run_id" text,
	"step_key" text,
	"words" text NOT NULL,
	"drafted_option_id" text,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "question_messages_sequence_check" CHECK ("sequence" > 0),
	CONSTRAINT "question_messages_author_check" CHECK (("user_id" IS NOT NULL AND "run_id" IS NULL AND "step_key" IS NULL AND "drafted_option_id" IS NULL) OR ("user_id" IS NULL AND "run_id" IS NOT NULL AND "step_key" IS NOT NULL))
);--> statement-breakpoint
CREATE TABLE "task_evidence" (
	"task_id" text,
	"run_file_id" text,
	"workspace_id" text NOT NULL,
	"position" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_evidence_pkey" PRIMARY KEY("task_id","run_file_id")
);--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "question_id" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "choice_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "chosen_by_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "precedent_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "write_backs_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_ref" text;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "kind" text DEFAULT 'rule' NOT NULL;--> statement-breakpoint
ALTER TABLE "proposal_applications" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_turn_level" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_answer_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "handed_on_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "contract" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_recommendation_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_blocks_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "decision_kind" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unattended_auto_option" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unanswered_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "unanswered_at" timestamp;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "holds_task_ids" text[];--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafts_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_agent" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "drafted_options_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_handled_sequence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_lease_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_sequence" integer;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "reply_turn_replied" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "closed_because" text;--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_status_check";--> statement-breakpoint
UPDATE "questions" SET "status" = 'no_longer_needed', "closed_because" = 'run_ended' WHERE "status" = 'cancelled';--> statement-breakpoint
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
CREATE INDEX "decisions_scope_created_idx" ON "decisions" ("scope_type","scope_id","created_at","id");--> statement-breakpoint
CREATE INDEX "decisions_question_id_idx" ON "decisions" ("question_id");--> statement-breakpoint
CREATE INDEX "live_events_decision_created_idx" ON "live_events" ("decision_id","created_at","id") WHERE "decision_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_question_sequence_uidx" ON "question_messages" ("question_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_idempotency_uidx" ON "question_messages" ("question_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "questions_open_unanswered_at_idx" ON "questions" ("unanswered_at") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "runs_workspace_loop_created_idx" ON "runs" ("workspace_id","loop_id","created_at","id") WHERE "parent_run_id" IS NULL;--> statement-breakpoint
CREATE INDEX "task_evidence_run_file_idx" ON "task_evidence" ("run_file_id");--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_question_id_questions_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_evidence" ADD CONSTRAINT "task_evidence_run_file_id_run_files_id_fkey" FOREIGN KEY ("run_file_id") REFERENCES "run_files"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "task_evidence_workspace_fence" BEFORE INSERT ON "task_evidence" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_mission_vision_question_check" CHECK ("scope_type" NOT IN ('mission', 'vision') OR "question_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "memories" ADD CONSTRAINT "memories_kind_check" CHECK ("kind" IN ('rule','taste'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_closed_because_check" CHECK (("status" = 'no_longer_needed' AND "closed_because" IS NOT NULL AND "closed_because" IN ('run_ended', 'run_replaced', 'withdrawn')) OR ("status" <> 'no_longer_needed' AND "closed_because" IS NULL));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_status_check" CHECK ("status" IN ('open', 'answered', 'resume_requested', 'resumed', 'resume_failed', 'expired', 'no_longer_needed'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_contract_check" CHECK (("contract" = 'legacy' AND "decision_options_json" IS NULL AND "decision_recommendation_json" IS NULL AND "decision_blocks_json" IS NULL AND "decision_kind" IS NULL AND "auto_option" IS NULL AND "unattended_auto_option" IS NULL AND "unanswered_json" IS NULL AND "holds_task_ids" IS NULL AND "drafts_json" IS NULL AND "reply_agent" IS NULL) OR ("contract" = 'decision' AND "decision_recommendation_json" IS NOT NULL AND "options" IS NULL AND "option_descriptions_json" IS NULL AND "recommended" IS NULL AND "recommendation_reason" IS NULL AND NOT "information_only" AND NOT "free_text" AND "default_value" IS NULL AND "default_at" IS NULL));--> statement-breakpoint
-- An approval of a ChangeRequest is now asked in the decision schema and answered by option id. One still open keeps
-- waiting for its person, so it moves to that schema here; a settled one keeps the answer it was given.
UPDATE "questions" AS "question"
SET
  "contract" = 'decision',
  "options" = NULL,
  "option_descriptions_json" = NULL,
  "recommended" = NULL,
  "recommendation_reason" = NULL,
  "information_only" = false,
  "free_text" = false,
  "default_value" = NULL,
  "default_at" = NULL,
  "decision_options_json" = jsonb_build_array(
    jsonb_build_object(
      'id', 'approve',
      'label', 'Approve',
      'consequence', 'Approves its head' || coalesce(' at ' || left("question"."approves_head_commit_sha", 8), '') || ' as you, as approving it on its page does, and its Run goes on.',
      'action', left('Approve ' || CASE WHEN "change"."provider" IN ('gitlab', 'azure-devops', 'gitee') THEN '!' ELSE '#' END || "change"."external_id", 60)
    ),
    jsonb_build_object(
      'id', 'request_changes',
      'label', 'Request changes',
      'consequence', 'Records that you request changes on it, with what you write as the summary, as its page does.',
      'action', 'Request changes'
    )
  ),
  "answer_schema_json" = '{"type":"object","properties":{"option":{"type":"string","const":"request_changes"},"summary":{"type":"string","minLength":1,"maxLength":4000}},"required":["option","summary"],"additionalProperties":false,"description":"what to change, as {\"option\":\"request_changes\",\"summary\":\"<what to change>\"}"}'::jsonb,
  "decision_recommendation_json" = '{"option":"approve","why":"Its Run waits only for this approval; read the diff and its checks first."}'::jsonb,
  "decision_blocks_json" = jsonb_build_array(jsonb_build_object('kind', 'diff', 'changeRequestId', "change"."id")),
  "decision_kind" = 'person_approval',
  "unanswered_json" = '{"waits":true}'::jsonb
FROM "change_requests" AS "change"
WHERE "change"."id" = "question"."approves_change_request_id"
  AND "question"."status" = 'open'
  AND "question"."contract" = 'legacy';