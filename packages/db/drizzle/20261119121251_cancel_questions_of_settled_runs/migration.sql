-- A Run that settled before its open Questions were cancelled with it still holds them, and no answer can reach it.
UPDATE "questions" SET "status" = 'cancelled', "resolved_at" = now(), "updated_at" = now()
FROM "runs"
WHERE "runs"."id" = "questions"."run_id"
  AND "questions"."status" = 'open'
  AND "runs"."status" NOT IN ('pending', 'running', 'blocked');
