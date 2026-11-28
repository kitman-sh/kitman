ALTER TABLE "work_units" ADD COLUMN "root_run_created_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
WITH RECURSIVE trees AS (
  SELECT "id", "created_at" AS "root_created_at" FROM "runs" WHERE "parent_run_id" IS NULL
  UNION ALL
  SELECT "child"."id", "trees"."root_created_at" FROM "runs" "child" JOIN "trees" ON "child"."parent_run_id" = "trees"."id"
)
UPDATE "work_units" SET "root_run_created_at" = "trees"."root_created_at" FROM "trees" WHERE "trees"."id" = "work_units"."run_id";--> statement-breakpoint
DROP INDEX "work_units_claim_idx";--> statement-breakpoint
CREATE INDEX "work_units_claim_idx" ON "work_units" ("kind","team_id","root_run_created_at","created_at") WHERE "status" = 'active';--> statement-breakpoint
DROP INDEX "work_units_workspace_claim_idx";--> statement-breakpoint
CREATE INDEX "work_units_workspace_claim_idx" ON "work_units" ("workspace_id","root_run_created_at","created_at","id") WHERE "status" = 'active';