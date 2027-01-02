CREATE TABLE "decision_push_outbox" (
	"device_id" text,
	"workspace_id" text NOT NULL,
	"recipient_user_id" text NOT NULL,
	"decision_ref" text,
	"decision_id" text,
	"due_at" timestamp DEFAULT now() NOT NULL,
	"sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "decision_push_outbox_pkey" PRIMARY KEY("device_id","decision_ref","decision_id")
);--> statement-breakpoint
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
ALTER TABLE "decisions" ADD COLUMN "question_id" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "choice_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "chosen_by_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "precedent_json" jsonb;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "write_backs_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "no_pm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_ref" text;--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "decision_id" text;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "kind" text DEFAULT 'rule' NOT NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "scope_json" jsonb;--> statement-breakpoint
ALTER TABLE "proposal_applications" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "asker_writing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "decisions" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_turn_level" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pm_answer_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "handed_on_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "overturns_json" jsonb;--> statement-breakpoint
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
ALTER TABLE "questions" ADD COLUMN "pending_answer_json" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "pending_answer_settles_at" timestamp;--> statement-breakpoint
ALTER TABLE "user_agent_preferences" ADD COLUMN "undo_window_seconds" integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "caught_up_days" integer DEFAULT 14 NOT NULL;--> statement-breakpoint
CREATE INDEX "decision_push_outbox_due_idx" ON "decision_push_outbox" ("due_at") WHERE "sent_at" IS NULL;--> statement-breakpoint
CREATE INDEX "decision_push_outbox_decision_idx" ON "decision_push_outbox" ("decision_ref","decision_id");--> statement-breakpoint
CREATE INDEX "decisions_scope_created_idx" ON "decisions" ("scope_type","scope_id","created_at","id");--> statement-breakpoint
CREATE INDEX "decisions_question_id_idx" ON "decisions" ("question_id");--> statement-breakpoint
CREATE INDEX "live_events_decision_created_idx" ON "live_events" ("decision_id","created_at","id") WHERE "decision_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_question_sequence_uidx" ON "question_messages" ("question_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "question_messages_idempotency_uidx" ON "question_messages" ("question_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "questions_open_unanswered_at_idx" ON "questions" ("unanswered_at") WHERE "status" = 'open';--> statement-breakpoint
CREATE INDEX "questions_open_pending_settles_at_idx" ON "questions" ("pending_answer_settles_at") WHERE "status" = 'open' AND "pending_answer_settles_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "questions_open_overturns_decision_uidx" ON "questions" (("overturns_json"->>'decisionId')) WHERE "status" = 'open' AND "overturns_json" IS NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_question_decision_inbox_recipients(
  p_workspace_id text,
  p_responder_policy jsonb
)
 RETURNS text[]
 LANGUAGE sql
 STABLE
AS $$
  SELECT array_agg(DISTINCT u.user_id)
  FROM (
    SELECT jsonb_array_elements_text(coalesce(p_responder_policy->'eligibleMemberIds', '[]'::jsonb)) AS user_id
    UNION
    SELECT m."user_id"
    FROM "members" AS m
    WHERE m."organization_id" = p_workspace_id
      AND m."role" IN ('owner', 'admin')
      AND coalesce((p_responder_policy->>'allowWorkspaceAdmins')::boolean, false)
  ) AS u
  WHERE u.user_id IS NOT NULL AND u.user_id <> '';
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_run_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "workspace_id" text;
  "old_owner" text;
  "new_owner" text;
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "new_owner" := NEW."trigger_json"->'metadata'->>'requestedByUserId';
    SELECT array_agg(DISTINCT u) INTO "recipients"
    FROM (
      SELECT "new_owner" AS u
      UNION
      SELECT earlier."trigger_json"->'metadata'->>'requestedByUserId' AS u
      FROM "runs" AS earlier
      WHERE earlier."workspace_id" = NEW."workspace_id"
        AND earlier."parent_run_id" IS NULL
        AND earlier."id" <> NEW."id"
        AND earlier."status" IN ('failed', 'expired', 'canceled')
        AND (
          (NEW."task_id" IS NOT NULL AND earlier."task_id" = NEW."task_id")
          OR (NEW."retried_by_run_id" IS NOT NULL AND earlier."id" = NEW."retried_by_run_id")
        )
    ) AS owners
    WHERE u IS NOT NULL AND u <> '';
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := OLD."workspace_id";
    "old_owner" := OLD."trigger_json"->'metadata'->>'requestedByUserId';
    "recipients" := ARRAY["old_owner"];
  ELSE
    IF OLD."parent_run_id" IS NOT NULL AND NEW."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "old_owner" := OLD."trigger_json"->'metadata'->>'requestedByUserId';
    "new_owner" := NEW."trigger_json"->'metadata'->>'requestedByUserId';

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."parent_run_id" IS NOT DISTINCT FROM NEW."parent_run_id"
      AND OLD."paused_at" IS NOT DISTINCT FROM NEW."paused_at"
      AND OLD."retried_by_run_id" IS NOT DISTINCT FROM NEW."retried_by_run_id"
      AND OLD."display_since_kind" IS NOT DISTINCT FROM NEW."display_since_kind"
      AND OLD."display_since" IS NOT DISTINCT FROM NEW."display_since"
      AND OLD."task_id" IS NOT DISTINCT FROM NEW."task_id"
      AND OLD."not_resumable_reason" IS NOT DISTINCT FROM NEW."not_resumable_reason"
      AND OLD."latest_closure_json" IS NOT DISTINCT FROM NEW."latest_closure_json"
      AND "old_owner" IS NOT DISTINCT FROM "new_owner"
    THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY["old_owner", "new_owner"];
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients("workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "runs_decision_inbox_trg"
AFTER INSERT OR UPDATE OR DELETE ON "runs"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_run_decision_inbox();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_task_state_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF OLD."state_category" IS NOT DISTINCT FROM NEW."state_category" THEN
    RETURN NULL;
  END IF;

  IF OLD."state_category" NOT IN ('completed', 'canceled') AND NEW."state_category" NOT IN ('completed', 'canceled') THEN
    RETURN NULL;
  END IF;

  SELECT array_agg(DISTINCT r."trigger_json"->'metadata'->>'requestedByUserId') INTO "recipients"
  FROM "runs" AS r
  WHERE r."workspace_id" = NEW."workspace_id"
    AND r."task_id" = NEW."id"
    AND r."parent_run_id" IS NULL
    AND r."status" IN ('failed', 'expired', 'canceled')
    AND r."trigger_json"->'metadata'->>'requestedByUserId' IS NOT NULL;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "tasks_state_decision_inbox_trg"
AFTER UPDATE ON "tasks"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_task_state_decision_inbox();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_decision_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."question_id" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."question_id" IS NULL AND NEW."question_id" IS NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."write_backs_json" IS NOT DISTINCT FROM NEW."write_backs_json"
      AND OLD."precedent_json" IS NOT DISTINCT FROM NEW."precedent_json"
      AND OLD."chosen_by_json" IS NOT DISTINCT FROM NEW."chosen_by_json"
      AND OLD."choice_json" IS NOT DISTINCT FROM NEW."choice_json"
      AND OLD."no_pm" IS NOT DISTINCT FROM NEW."no_pm"
      AND OLD."supersedes_decision_id" IS NOT DISTINCT FROM NEW."supersedes_decision_id"
      AND OLD."title" IS NOT DISTINCT FROM NEW."title"
      AND OLD."question_id" IS NOT DISTINCT FROM NEW."question_id"
    THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM "questions" AS q
  CROSS JOIN LATERAL unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(q."workspace_id", q."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE q."id" IN (
    NEW."question_id",
    CASE WHEN TG_OP = 'UPDATE' THEN OLD."question_id" ELSE NULL END
  )
    AND u IS NOT NULL
    AND u <> '';

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "decisions_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "decisions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_decision_decision_inbox();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_overturn_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."overturns_json" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."overturns_json" IS NULL AND NEW."overturns_json" IS NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."overturns_json" IS NOT DISTINCT FROM NEW."overturns_json"
    THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM "decisions" AS d
  JOIN "questions" AS q ON q."id" = d."question_id"
  CROSS JOIN LATERAL unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(q."workspace_id", q."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE d."id" IN (
    NEW."overturns_json"->>'decisionId',
    CASE WHEN TG_OP = 'UPDATE' THEN OLD."overturns_json"->>'decisionId' ELSE NULL END
  )
    AND u IS NOT NULL
    AND u <> '';

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "questions_overturn_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_overturn_decision_inbox();--> statement-breakpoint
-- Close every open Question that a pre-protocol-7 bundle opened through PutQuestion as no_longer_needed (withdrawn),
-- and record question.settled for each so waiting Runs read it as settlement.
WITH closed AS (
  UPDATE "questions"
  SET
    "status" = 'no_longer_needed',
    "closed_because" = 'withdrawn',
    "pending_answer_json" = NULL,
    "pending_answer_settles_at" = NULL,
    "pm_turn" = CASE WHEN "pm_turn" = 'open' THEN 'ended' ELSE "pm_turn" END,
    "pm_turn_level" = CASE WHEN "pm_turn" = 'open' THEN NULL ELSE "pm_turn_level" END,
    "pm_turn_ended_at" = CASE WHEN "pm_turn" = 'open' THEN now() ELSE "pm_turn_ended_at" END,
    "asker_writing" = false,
    "reply_turn_lease_id" = NULL,
    "reply_turn_sequence" = NULL,
    "reply_turn_replied" = false,
    "resolved_at" = now(),
    "updated_at" = now()
  WHERE "status" = 'open'
    AND "contract" = 'legacy'
    AND "deferred_name" IS NOT NULL
    AND "step_attempt_id" IS NULL
    AND "approves_change_request_id" IS NULL
    AND "approves_deploy_id" IS NULL
    AND "confirms_feedback_draft_id" IS NULL
    AND "network_host" IS NULL
    AND "refused_push" IS NULL
    AND "held_verification_id" IS NULL
    AND "overturns_json" IS NULL
  RETURNING
    "id",
    "workspace_id",
    "team_id",
    "run_id",
    "step_key",
    "pm_mission_id",
    "resolved_at"
),
counts AS (
  SELECT "workspace_id", count(*)::bigint AS "cnt"
  FROM closed
  GROUP BY "workspace_id"
),
seq AS (
  INSERT INTO "event_sequences" ("workspace_id", "last")
  SELECT "workspace_id", "cnt" FROM counts
  ON CONFLICT ("workspace_id") DO UPDATE
    SET "last" = "event_sequences"."last" + EXCLUDED."last"
  RETURNING "workspace_id", "last"
),
numbered AS (
  SELECT
    c.*,
    r."resource_version",
    'question.settled:' || c."run_id" || ':' || c."id" AS "event_id",
    'question.settled:' || c."run_id" AS "dedupe_scope",
    COALESCE(
      c."pm_mission_id",
      (
        SELECT m."id"
        FROM "missions" AS m
        WHERE m."pm_child_run_id" = c."run_id"
          AND m."workspace_id" = c."workspace_id"
        LIMIT 1
      )
    ) AS "mission_id",
    seq."last" - counts."cnt" + row_number() OVER (PARTITION BY c."workspace_id" ORDER BY c."id") AS "sequence",
    jsonb_build_object(
      'closedBecause', 'withdrawn',
      'name', c."step_key",
      'questionId', c."id",
      'runId', c."run_id",
      'status', 'no_longer_needed'
    ) AS "payload_json"
  FROM closed AS c
  INNER JOIN "runs" AS r ON r."id" = c."run_id"
  INNER JOIN counts ON counts."workspace_id" = c."workspace_id"
  INNER JOIN seq ON seq."workspace_id" = c."workspace_id"
),
inserted_events AS (
  INSERT INTO "events" (
    "id",
    "workspace_id",
    "team_id",
    "source_kind",
    "event_type",
    "source_json",
    "auth_json",
    "subject_json",
    "correlation_json",
    "occurred_at",
    "received_at",
    "ordering_json",
    "payload_schema_json",
    "payload_json",
    "payload_digest",
    "dedupe_scope",
    "dedupe_key_digest",
    "dedupe_basis",
    "created_at",
    "sequence"
  )
  SELECT
    n."event_id",
    n."workspace_id",
    n."team_id",
    'domain',
    'question.settled',
    jsonb_build_object(
      'kind', 'domain',
      'producer', jsonb_build_object('kind', 'run', 'id', n."run_id"),
      'transactionId', n."event_id",
      'eventId', n."event_id",
      'aggregate', jsonb_build_object('kind', 'run', 'id', n."run_id"),
      'aggregateVersion', n."resource_version"
    ),
    jsonb_build_object(
      'mode', 'transactional_outbox',
      'producer', jsonb_build_object('kind', 'run', 'id', n."run_id"),
      'transactionId', n."event_id"
    ),
    jsonb_build_object('kind', 'run', 'id', n."run_id"),
    jsonb_build_object('runId', n."run_id")
      || CASE WHEN n."mission_id" IS NOT NULL THEN jsonb_build_object('missionId', n."mission_id") ELSE '{}'::jsonb END,
    n."resolved_at",
    n."resolved_at",
    jsonb_build_object(
      'key', 'run:' || n."run_id",
      'guarantee', 'transaction',
      'gapPolicy', 'process_arrival'
    ),
    jsonb_build_object(
      'kind', 'typebox_ref',
      'name', 'question.settled',
      'version', '1',
      'sha256', encode(sha256(convert_to('{"eventType":"question.settled","version":"1"}', 'UTF8')), 'hex')
    ),
    n."payload_json",
    encode(
      sha256(
        convert_to(
          '{"closedBecause":"withdrawn","name":' || to_json(n."step_key")::text
            || ',"questionId":' || to_json(n."id")::text
            || ',"runId":' || to_json(n."run_id")::text
            || ',"status":"no_longer_needed"}',
          'UTF8'
        )
      ),
      'hex'
    ),
    n."dedupe_scope",
    encode(sha256(convert_to(to_json(n."id")::text, 'UTF8')), 'hex'),
    'transaction_event',
    n."resolved_at",
    n."sequence"
  FROM numbered AS n
  ON CONFLICT ("workspace_id", "dedupe_scope", "dedupe_key_digest") DO NOTHING
  RETURNING "id"
)
INSERT INTO "event_dispatches" ("event_id", "queued_at")
SELECT "id", now() FROM inserted_events
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "decision_push_outbox" ADD CONSTRAINT "decision_push_outbox_device_id_push_subscriptions_id_fkey" FOREIGN KEY ("device_id") REFERENCES "push_subscriptions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_push_outbox" ADD CONSTRAINT "decision_push_outbox_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_decision_push(
  p_workspace_id text,
  p_decision_ref text,
  p_decision_id text,
  p_recipients text[]
)
 RETURNS void
 LANGUAGE plpgsql
AS $$
BEGIN
  IF p_recipients IS NULL OR cardinality(p_recipients) = 0 THEN
    RETURN;
  END IF;

  INSERT INTO "decision_push_outbox" (
    "device_id",
    "workspace_id",
    "recipient_user_id",
    "decision_ref",
    "decision_id",
    "due_at",
    "created_at"
  )
  SELECT
    ps."id",
    p_workspace_id,
    ps."user_id",
    p_decision_ref,
    p_decision_id,
    now(),
    now()
  FROM "push_subscriptions" AS ps
  WHERE ps."enabled" = true
    AND ps."decisions" = true
    AND ps."user_id" = ANY(p_recipients)
  ON CONFLICT ("device_id", "decision_ref", "decision_id") DO NOTHING;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_question_decision_push()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "new_in_needs_you" boolean;
  "old_in_needs_you" boolean;
  "recipients" text[];
BEGIN
  "new_in_needs_you" :=
    NEW."status" = 'open'
    AND (NEW."deferred_name" IS NOT NULL OR NEW."step_attempt_id" IS NOT NULL OR NEW."overturns_json" IS NOT NULL)
    AND (NEW."pm_turn" IS NULL OR NEW."pm_turn" = 'ended');

  IF NOT "new_in_needs_you" THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    "old_in_needs_you" :=
      OLD."status" = 'open'
      AND (OLD."deferred_name" IS NOT NULL OR OLD."step_attempt_id" IS NOT NULL OR OLD."overturns_json" IS NOT NULL)
      AND (OLD."pm_turn" IS NULL OR OLD."pm_turn" = 'ended');

    IF "old_in_needs_you" AND OLD."responder_policy_json" IS NOT DISTINCT FROM NEW."responder_policy_json" THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(NEW."workspace_id", NEW."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE u IS NOT NULL
    AND u <> ''
    AND EXISTS (
      SELECT 1
      FROM "runs" AS r
      WHERE r."id" = NEW."run_id"
        AND r."workspace_id" = NEW."workspace_id"
        AND (
          r."team_id" IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM "teams" AS t
            WHERE t."id" = r."team_id"
              AND t."visibility" = 'private'
              AND NOT EXISTS (
                SELECT 1
                FROM "team_members" AS tm
                WHERE tm."team_id" = t."id"
                  AND tm."user_id" = u
              )
          )
        )
    );

  PERFORM public.kitman_enqueue_decision_push(NEW."workspace_id", 'question', NEW."id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "questions_decision_push_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_enqueue_question_decision_push();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_proposal_decision_push()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "new_waiting" boolean;
  "old_waiting" boolean;
  "recipients" text[];
BEGIN
  "new_waiting" := NEW."status" IN ('proposed', 'in_review');

  IF NOT "new_waiting" THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    "old_waiting" := OLD."status" IN ('proposed', 'in_review');

    IF "old_waiting"
      AND OLD."approval_policy_json" IS NOT DISTINCT FROM NEW."approval_policy_json"
      AND OLD."team_id" IS NOT DISTINCT FROM NEW."team_id"
      AND OLD."target_type" IS NOT DISTINCT FROM NEW."target_type"
      AND OLD."target_id" IS NOT DISTINCT FROM NEW."target_id"
    THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM unnest(
    coalesce(
      public.kitman_proposal_decision_inbox_recipients(
        NEW."workspace_id",
        NEW."team_id",
        NEW."target_type",
        NEW."target_id",
        NEW."approval_policy_json"
      ),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE u IS NOT NULL
    AND u <> ''
    AND (
      NEW."target_type" <> 'mission'
      OR NEW."target_id" IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM "visions" AS v
        WHERE v."id" = NEW."target_id"
          AND v."visibility" = 'private'
          AND NOT EXISTS (
            SELECT 1
            FROM "vision_members" AS vm
            WHERE vm."vision_id" = v."id"
              AND vm."user_id" = u
          )
      )
    )
    AND (
      NEW."target_type" = 'mission'
      OR coalesce(NEW."approval_policy_json"->>'mode', '') = 'require_workspace_owner_or_admin'
      OR (
        NOT (NEW."proposed_by_actor_type" = 'human' AND NEW."proposed_by_actor_id" = u)
        AND (
          NEW."delegated_by_user_id" IS DISTINCT FROM u
          OR (
            NEW."target_type" = 'task'
            AND NEW."approval_policy_json"->>'mode' = 'require_other_team_member'
            AND NEW."proposed_by_actor_type" = 'delegated_agent'
            AND NEW."proposed_by_actor_id" LIKE 'run:%'
          )
        )
      )
    );

  PERFORM public.kitman_enqueue_decision_push(NEW."workspace_id", 'proposal', NEW."id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "proposals_decision_push_trg"
AFTER INSERT OR UPDATE ON "proposals"
FOR EACH ROW EXECUTE FUNCTION public.kitman_enqueue_proposal_decision_push();--> statement-breakpoint
ALTER TABLE "question_messages" ADD CONSTRAINT "question_messages_question_id_questions_id_fkey" FOREIGN KEY ("question_id") REFERENCES "questions"("id") ON DELETE CASCADE;--> statement-breakpoint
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
  AND "question"."contract" = 'legacy';--> statement-breakpoint
ALTER TABLE "user_agent_preferences" ADD CONSTRAINT "user_agent_preferences_undo_window_check" CHECK ("undo_window_seconds" >= 0 AND "undo_window_seconds" <= 300);--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_decision_inbox_recipients(
  p_workspace_id text,
  p_user_ids text[]
)
 RETURNS void
 LANGUAGE plpgsql
AS $$
DECLARE
  "inserted_id" text;
BEGIN
  IF p_user_ids IS NULL OR cardinality(p_user_ids) = 0 THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

  FOR "inserted_id" IN
    INSERT INTO "live_events" (
      "id",
      "workspace_id",
      "recipient_user_id",
      "type",
      "source",
      "subject",
      "data_json",
      "invalidation_keys"
    )
    SELECT
      gen_random_uuid()::text,
      p_workspace_id,
      recipient.user_id,
      'dev.kitman.decision_inbox.changed.v1',
      'kitman.decision_inbox',
      'decision_inbox:' || recipient.user_id,
      jsonb_build_object(
        'kind', 'decision_inbox',
        'operation', 'changed',
        'workspaceId', p_workspace_id
      ),
      jsonb_build_array('decisionInbox:' || recipient.user_id)
    FROM (
      SELECT DISTINCT u AS user_id
      FROM unnest(p_user_ids) AS u
      WHERE u IS NOT NULL AND u <> ''
    ) AS recipient
    RETURNING "id"
  LOOP
    PERFORM pg_notify(
      'kitman_live_event_fanout',
      json_build_object('eventId', "inserted_id", 'workspaceId', p_workspace_id)::text
    );
  END LOOP;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_question_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'open' OR NEW."pm_turn" = 'open' THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."pm_turn" IS NOT DISTINCT FROM NEW."pm_turn"
      AND OLD."responder_policy_json" IS NOT DISTINCT FROM NEW."responder_policy_json"
      AND OLD."pending_answer_json" IS NOT DISTINCT FROM NEW."pending_answer_json"
      AND OLD."handed_on_json" IS NOT DISTINCT FROM NEW."handed_on_json"
      AND OLD."asker_writing" IS NOT DISTINCT FROM NEW."asker_writing"
      AND OLD."decision_kind" IS NOT DISTINCT FROM NEW."decision_kind"
      AND OLD."prompt" IS NOT DISTINCT FROM NEW."prompt"
      AND OLD."decision_options_json" IS NOT DISTINCT FROM NEW."decision_options_json"
      AND OLD."drafted_options_json" IS NOT DISTINCT FROM NEW."drafted_options_json"
    THEN
      RETURN NULL;
    END IF;

    IF OLD."pm_turn" = 'open' AND NEW."pm_turn" = 'open' THEN
      RETURN NULL;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT u.user_id) INTO "recipients"
    FROM (
      SELECT jsonb_array_elements_text(coalesce(NEW."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT m."user_id"
      FROM "members" AS m
      WHERE m."organization_id" = NEW."workspace_id"
        AND m."role" IN ('owner', 'admin')
        AND coalesce((NEW."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
    ) AS u
    WHERE u.user_id IS NOT NULL AND u.user_id <> '';
  ELSE
    SELECT array_agg(DISTINCT u.user_id) INTO "recipients"
    FROM (
      SELECT jsonb_array_elements_text(coalesce(NEW."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT jsonb_array_elements_text(coalesce(OLD."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT m."user_id"
      FROM "members" AS m
      WHERE m."organization_id" = NEW."workspace_id"
        AND m."role" IN ('owner', 'admin')
        AND (
          coalesce((NEW."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
          OR coalesce((OLD."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
        )
    ) AS u
    WHERE u.user_id IS NOT NULL AND u.user_id <> '';
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "questions_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_question_decision_inbox();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_proposal_decision_inbox_recipients(
  p_workspace_id text,
  p_team_id text,
  p_target_type text,
  p_target_id text,
  p_approval_policy jsonb
)
 RETURNS text[]
 LANGUAGE sql
 STABLE
AS $$
  SELECT array_agg(DISTINCT u.user_id)
  FROM (
    SELECT v."owner_id" AS user_id
    FROM "visions" AS v
    WHERE p_target_type = 'mission'
      AND p_target_id IS NOT NULL
      AND v."id" = p_target_id
      AND v."owner_id" IS NOT NULL
    UNION
    SELECT m."user_id"
    FROM "members" AS m
    WHERE m."organization_id" = p_workspace_id
      AND (
        (
          (p_target_type = 'mission' OR p_approval_policy->>'mode' = 'require_workspace_owner_or_admin')
          AND m."role" IN ('owner', 'admin')
        )
        OR (
          p_target_type <> 'mission'
          AND coalesce(p_approval_policy->>'mode', '') <> 'require_workspace_owner_or_admin'
          AND (
            p_team_id IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM "teams" AS t
              WHERE t."id" = p_team_id
                AND t."visibility" = 'private'
                AND NOT EXISTS (
                  SELECT 1
                  FROM "team_members" AS tm
                  WHERE tm."team_id" = t."id"
                    AND tm."user_id" = m."user_id"
                )
            )
          )
        )
      )
  ) AS u
  WHERE u.user_id IS NOT NULL AND u.user_id <> '';
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_proposal_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" NOT IN ('proposed', 'in_review') THEN
      RETURN NULL;
    END IF;

    "recipients" := public.kitman_proposal_decision_inbox_recipients(
      NEW."workspace_id",
      NEW."team_id",
      NEW."target_type",
      NEW."target_id",
      NEW."approval_policy_json"
    );
  ELSE
    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."approval_policy_json" IS NOT DISTINCT FROM NEW."approval_policy_json"
      AND OLD."team_id" IS NOT DISTINCT FROM NEW."team_id"
      AND OLD."target_type" IS NOT DISTINCT FROM NEW."target_type"
      AND OLD."target_id" IS NOT DISTINCT FROM NEW."target_id"
      AND OLD."asker_writing" IS NOT DISTINCT FROM NEW."asker_writing"
      AND OLD."title" IS NOT DISTINCT FROM NEW."title"
      AND OLD."summary" IS NOT DISTINCT FROM NEW."summary"
    THEN
      RETURN NULL;
    END IF;

    IF OLD."status" NOT IN ('proposed', 'in_review')
      AND NEW."status" NOT IN ('proposed', 'in_review')
      AND OLD."status" IS NOT DISTINCT FROM NEW."status"
    THEN
      RETURN NULL;
    END IF;

    SELECT array_agg(DISTINCT u) INTO "recipients"
    FROM unnest(
      coalesce(
        public.kitman_proposal_decision_inbox_recipients(
          NEW."workspace_id",
          NEW."team_id",
          NEW."target_type",
          NEW."target_id",
          NEW."approval_policy_json"
        ),
        ARRAY[]::text[]
      ) ||
      coalesce(
        public.kitman_proposal_decision_inbox_recipients(
          OLD."workspace_id",
          OLD."team_id",
          OLD."target_type",
          OLD."target_id",
          OLD."approval_policy_json"
        ),
        ARRAY[]::text[]
      )
    ) AS u
    WHERE u IS NOT NULL AND u <> '';
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "proposals_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "proposals"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_proposal_decision_inbox();--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_mission_draft_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "workspace_id" text;
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."posted_at" IS NOT NULL OR NEW."addressee_user_id" IS NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY[NEW."addressee_user_id"];
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD."posted_at" IS NOT NULL OR OLD."addressee_user_id" IS NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := OLD."workspace_id";
    "recipients" := ARRAY[OLD."addressee_user_id"];
  ELSE
    IF OLD."posted_at" IS NOT NULL AND NEW."posted_at" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."addressee_user_id" IS NOT DISTINCT FROM NEW."addressee_user_id"
      AND OLD."posted_at" IS NOT DISTINCT FROM NEW."posted_at"
      AND OLD."health" IS NOT DISTINCT FROM NEW."health"
      AND OLD."note" IS NOT DISTINCT FROM NEW."note"
    THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY[OLD."addressee_user_id", NEW."addressee_user_id"];
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients("workspace_id", "recipients");
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "mission_updates_decision_inbox_trg"
AFTER INSERT OR UPDATE OR DELETE ON "mission_updates"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_mission_draft_decision_inbox();--> statement-breakpoint
ALTER TABLE "organizations" ADD CONSTRAINT "organizations_caught_up_days_check" CHECK ("caught_up_days" BETWEEN 1 AND 365);
