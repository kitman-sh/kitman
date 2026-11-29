-- A state_changed Notification names the category of the state it moved to. Ones stored before it did take it from the
-- state of that name in the Task's Team, unless the Team has no such state or its states of that name differ.
UPDATE "notifications" AS "notification" SET
  "payload_json" = "notification"."payload_json" || jsonb_build_object('stateCategory', "named"."category")
FROM (
  SELECT "tasks"."id" AS "task_id", "workflow_states"."name", min("workflow_states"."category") AS "category"
  FROM "tasks"
  JOIN "workflow_states" ON "workflow_states"."team_id" = "tasks"."team_id"
  GROUP BY "tasks"."id", "workflow_states"."name"
  HAVING count(DISTINCT "workflow_states"."category") = 1
) AS "named"
WHERE "notification"."kind" = 'state_changed'
  AND "notification"."subject_kind" = 'task'
  AND "named"."task_id" = "notification"."subject_id"
  AND "named"."name" = "notification"."payload_json" ->> 'state'
  AND NOT "notification"."payload_json" ? 'stateCategory';
