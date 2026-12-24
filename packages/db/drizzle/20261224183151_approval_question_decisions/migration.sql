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