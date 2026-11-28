-- An agent waiting on its Question is told when the Question leaves open, rather than asking every few seconds.
CREATE OR REPLACE FUNCTION "kitman_notify_question_settled"() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify(
    'kitman_work_signal_fanout',
    json_build_object(
      'workspaceId', NEW."workspace_id",
      'projectId', NEW."project_id",
      'workUnitId', NEW."step_attempt_id",
      'questionId', NEW."id",
      'claimable', false
    )::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "questions_agent_settled_signal" AFTER UPDATE OF "status" ON "questions"
FOR EACH ROW WHEN (NEW."step_attempt_id" IS NOT NULL AND OLD."status" = 'open' AND NEW."status" <> 'open')
EXECUTE FUNCTION "kitman_notify_question_settled"();
