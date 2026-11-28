ALTER TABLE "schedule_versions" ADD COLUMN IF NOT EXISTS "loop_id" text;
--> statement-breakpoint
ALTER TABLE "schedule_versions" DISABLE TRIGGER schedule_versions_immutable_trg;
--> statement-breakpoint
WITH "schedule_loop_candidates" AS (
  SELECT "schedule_versions"."id" AS "schedule_version_id", min("loops"."id") AS "loop_id"
  FROM "schedule_versions"
  INNER JOIN "loops"
    ON "loops"."workspace_id" = "schedule_versions"."workspace_id"
    AND "loops"."project_id" IS NOT DISTINCT FROM "schedule_versions"."project_id"
    AND "loops"."status" = 'active'
  WHERE "schedule_versions"."loop_id" IS NULL
  GROUP BY "schedule_versions"."id"
  HAVING count(*) = 1
)
UPDATE "schedule_versions"
SET "loop_id" = "schedule_loop_candidates"."loop_id"
FROM "schedule_loop_candidates"
WHERE "schedule_versions"."id" = "schedule_loop_candidates"."schedule_version_id";
--> statement-breakpoint
ALTER TABLE "schedule_versions" ENABLE TRIGGER schedule_versions_immutable_trg;
--> statement-breakpoint
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_loop_workspace_fkey"
  FOREIGN KEY ("loop_id", "workspace_id") REFERENCES "loops"("id", "workspace_id") ON DELETE RESTRICT;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "schedule_versions_loop_status_idx"
  ON "schedule_versions" ("loop_id", "status", "created_at", "id");
