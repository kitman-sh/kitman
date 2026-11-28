ALTER TABLE "loop_runs"
  ADD COLUMN "snapshot_id" text,
  ADD COLUMN "snapshot_digest" text,
  ADD COLUMN "closure_id" text,
  ADD COLUMN "closure_digest" text,
  ADD COLUMN "claimable" boolean NOT NULL DEFAULT false,
  ADD COLUMN "admitted_at" timestamp,
  ADD CONSTRAINT "loop_runs_snapshot_digest_check"
    CHECK ("snapshot_digest" IS NULL OR "snapshot_digest" ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT "loop_runs_closure_digest_check"
    CHECK ("closure_digest" IS NULL OR "closure_digest" ~ '^[a-f0-9]{64}$'),
  ADD CONSTRAINT "loop_runs_claimable_requires_closure_check"
    CHECK (
      NOT "claimable"
      OR (
        "snapshot_id" IS NOT NULL
        AND "snapshot_digest" IS NOT NULL
        AND "closure_id" IS NOT NULL
        AND "closure_digest" IS NOT NULL
        AND "admitted_at" IS NOT NULL
      )
    );

ALTER TABLE "loop_runs"
  ALTER COLUMN "claimable" DROP DEFAULT;
