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
ON CONFLICT DO NOTHING;