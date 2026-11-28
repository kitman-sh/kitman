ALTER TABLE "step_attempt_checkpoints" ADD COLUMN "session_file_id" text;--> statement-breakpoint
UPDATE "step_attempt_checkpoints" SET "session_file_id" = gen_random_uuid()::text WHERE "session_object_key" IS NOT NULL;--> statement-breakpoint
-- Each stored session becomes its attempt's checkpoint file under the same key; no digest was ever recorded for one.
INSERT INTO "run_files" ("id", "workspace_id", "codebase_id", "task_id", "run_id", "step", "step_attempt_id", "made_by", "purpose", "name", "content_type", "kind", "byte_size", "sha256", "status", "object_key", "slot_expires_at", "created_at", "updated_at")
SELECT "checkpoint"."session_file_id", "checkpoint"."workspace_id", "run"."project_id", "run"."task_id", "checkpoint"."run_id", "checkpoint"."step_key", "checkpoint"."step_attempt_id", 'agent', 'checkpoint', 'session.gz', 'application/gzip', 'other', coalesce("checkpoint"."session_byte_size", 0), '', 'available', "checkpoint"."session_object_key", now(), "checkpoint"."updated_at", "checkpoint"."updated_at"
FROM "step_attempt_checkpoints" AS "checkpoint"
INNER JOIN "runs" AS "run" ON "run"."id" = "checkpoint"."run_id"
WHERE "checkpoint"."session_file_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" DROP COLUMN "session_object_key";--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" DROP COLUMN "session_byte_size";--> statement-breakpoint
ALTER TABLE "step_attempt_checkpoints" ADD CONSTRAINT "step_attempt_checkpoints_session_file_id_run_files_id_fkey" FOREIGN KEY ("session_file_id") REFERENCES "run_files"("id") ON DELETE SET NULL;
