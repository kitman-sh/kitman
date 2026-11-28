ALTER TABLE "work_units" ADD COLUMN "claim_rank" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
DROP INDEX "work_units_claim_idx";--> statement-breakpoint
CREATE INDEX "work_units_claim_idx" ON "work_units" ("kind","team_id","claim_rank","root_run_created_at","created_at") WHERE "status" = 'active';--> statement-breakpoint
DROP INDEX "work_units_workspace_claim_idx";--> statement-breakpoint
CREATE INDEX "work_units_workspace_claim_idx" ON "work_units" ("workspace_id","claim_rank","root_run_created_at","created_at","id") WHERE "status" = 'active';--> statement-breakpoint
UPDATE "work_units" SET "claim_rank" = CASE
  WHEN "runs"."input_json"->>'changeRequestId' IS NOT NULL OR "runs"."input_json"->>'continuing' IS NOT NULL THEN 1
  ELSE 2
END
FROM "runs"
WHERE "runs"."id" = "work_units"."run_id"
  AND "runs"."parent_run_id" IS NULL
  AND "work_units"."kind" = 'orchestration'
  AND "work_units"."status" = 'active'
  AND "work_units"."lease_attempt" = 0
  AND NOT EXISTS (SELECT 1 FROM "work_units" "other" WHERE "other"."run_id" = "work_units"."run_id" AND "other"."id" <> "work_units"."id");
