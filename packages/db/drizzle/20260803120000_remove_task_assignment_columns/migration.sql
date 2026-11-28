-- An assignment is human participation, not an execution selector.  Preserve
-- it before deleting the obsolete columns.  The deterministic key makes this
-- safe to replay, while the unique task/user key also respects a member added
-- by a user before this migration is applied.
INSERT INTO "task_members" (
  "id", "task_id", "workspace_id", "user_id", "role", "capabilities_json",
  "created_by_actor_type", "created_by_actor_id", "created_at", "updated_at"
)
SELECT
  'legacy-task-assignment:' || task."id",
  task."id",
  task."workspace_id",
  task."assigned_to_user_id",
  'participant',
  '["read", "comment", "answer_question", "review"]'::jsonb,
  'human',
  task."assigned_to_user_id",
  task."created_at",
  task."updated_at"
FROM "tasks" task
JOIN "users" assigned_user ON assigned_user."id" = task."assigned_to_user_id"
WHERE task."assigned_to_user_id" IS NOT NULL
ON CONFLICT ("task_id", "user_id") DO NOTHING;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "tasks" task
    JOIN "users" assigned_user ON assigned_user."id" = task."assigned_to_user_id"
    LEFT JOIN "task_members" member
      ON member."task_id" = task."id" AND member."user_id" = task."assigned_to_user_id"
    WHERE task."assigned_to_user_id" IS NOT NULL AND member."id" IS NULL
  ) THEN
    RAISE EXCEPTION 'Task assignment backfill omitted an eligible assignment';
  END IF;
END $$;

DROP INDEX IF EXISTS "tasks_assigned_agent_identity_id_idx";
ALTER TABLE "tasks" DROP COLUMN "assigned_to_user_id";
ALTER TABLE "tasks" DROP COLUMN "assigned_agent_identity_id";
