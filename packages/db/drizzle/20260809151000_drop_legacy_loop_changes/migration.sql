ALTER TABLE "loop_bundle_artifacts" DROP CONSTRAINT IF EXISTS "loop_bundle_artifacts_loop_change_fkey";
DROP INDEX IF EXISTS "loop_bundle_artifacts_loop_change_idx";
ALTER TABLE "loop_bundle_artifacts" DROP COLUMN IF EXISTS "loop_change_id";
DROP TABLE IF EXISTS "loop_changes";
