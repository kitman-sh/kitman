ALTER TABLE "questions" ADD COLUMN "reopened_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_since" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_ended_at" timestamp;--> statement-breakpoint
ALTER TABLE "runner_replicas" ADD COLUMN "live_before_until" timestamp;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "reach_changed_at" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "display_since" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "display_since_kind" text;--> statement-breakpoint
-- As `ownDisplayKind` in packages/application/src/run-display-record.ts reads it. `display_since` stays null: when each
-- Run entered its kind is unknown, but its next change is not.
UPDATE "runs" SET "display_since_kind" = CASE
  WHEN "runs"."status" = 'completed' THEN 'succeeded'
  WHEN "runs"."status" = 'canceled' THEN 'stopped'
  WHEN "runs"."status" IN ('failed', 'expired') THEN 'failed'
  WHEN "runs"."paused_at" IS NOT NULL THEN 'paused'
  WHEN EXISTS (SELECT 1 FROM "questions" WHERE "questions"."run_id" = "runs"."id" AND "questions"."status" = 'open') THEN 'needs_you'
  WHEN "runs"."status" = 'pending' OR ("runs"."status" = 'running' AND NOT coalesce((
    SELECT "claimed_unit"."status" IN ('suspended', 'completed', 'failed')
      OR ("claimed_unit"."status" = 'active' AND "claimed_unit"."lease_id" IS NOT NULL)
    FROM "work_units" AS "claimed_unit"
    WHERE "claimed_unit"."run_id" = "runs"."id" AND "claimed_unit"."kind" = 'orchestration' AND "claimed_unit"."lease_attempt" > 0
    ORDER BY "claimed_unit"."created_at" DESC, "claimed_unit"."id" DESC
    LIMIT 1
  ), false)) THEN 'queued'
  ELSE 'running'
END;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "waited_on_children_at" timestamp;--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "runner_reach_changed_at" timestamp;