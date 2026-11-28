-- A Step parked on its agent's Question is claimable again once the Question closes, so this wakes idle slots.
CREATE OR REPLACE FUNCTION "kitman_notify_question_settled"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object(
      'workspaceId', NEW."workspace_id",
      'teamId', NEW."team_id",
      'workUnitId', NEW."step_attempt_id",
      'questionId', NEW."id"
    )::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
