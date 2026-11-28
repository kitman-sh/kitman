ALTER TABLE "workflow_runs"
  ADD COLUMN IF NOT EXISTS "snapshot_id" text,
  ADD COLUMN IF NOT EXISTS "snapshot_digest" text,
  ADD COLUMN IF NOT EXISTS "closure_id" text,
  ADD COLUMN IF NOT EXISTS "closure_digest" text,
  ADD COLUMN IF NOT EXISTS "claimable" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "admitted_at" timestamp;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_closure_digest_idx"
  ON "workflow_runs" USING btree ("closure_digest");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "workflow_runs_claimable_status_idx"
  ON "workflow_runs" USING btree ("claimable", "status", "created_at");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_runs_snapshot_digest_check') THEN
    ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_snapshot_digest_check"
      CHECK ("snapshot_digest" IS NULL OR "snapshot_digest" ~ '^[a-f0-9]{64}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_runs_closure_digest_check') THEN
    ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_closure_digest_check"
      CHECK ("closure_digest" IS NULL OR "closure_digest" ~ '^[a-f0-9]{64}$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'workflow_runs_claimable_requires_closure_check') THEN
    ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_claimable_requires_closure_check"
      CHECK (NOT "claimable" OR ("snapshot_id" IS NOT NULL AND "snapshot_digest" IS NOT NULL AND "closure_id" IS NOT NULL AND "closure_digest" IS NOT NULL AND "admitted_at" IS NOT NULL));
  END IF;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "resolved_run_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "root_run_id" text NOT NULL,
  "run_id" text NOT NULL,
  "parent_snapshot_id" text,
  "snapshot_json" jsonb NOT NULL,
  "snapshot_digest" text NOT NULL,
  "input_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "resolved_run_snapshots_snapshot_digest_chk" CHECK ("snapshot_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "resolved_run_snapshots_input_digest_chk" CHECK ("input_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "resolved_run_snapshots_json_digest_chk" CHECK ("snapshot_json"->>'digest' = "snapshot_digest"),
  CONSTRAINT "resolved_run_snapshots_json_input_digest_chk" CHECK ("snapshot_json"->'input'->>'digest' = "input_digest"),
  CONSTRAINT "resolved_run_snapshots_parent_fkey" FOREIGN KEY ("parent_snapshot_id") REFERENCES "resolved_run_snapshots"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "resolved_run_snapshots_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "resolved_run_snapshots_id_workspace_uidx" UNIQUE ("id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_run_snapshots_workspace_created_idx"
  ON "resolved_run_snapshots" USING btree ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_run_snapshots_root_run_idx"
  ON "resolved_run_snapshots" USING btree ("root_run_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_run_snapshots_digest_idx"
  ON "resolved_run_snapshots" USING btree ("snapshot_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "resolved_run_snapshots_run_uidx"
  ON "resolved_run_snapshots" USING btree ("run_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "execution_closures" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text,
  "root_run_id" text NOT NULL,
  "run_id" text NOT NULL,
  "snapshot_id" text NOT NULL,
  "closure_version" integer DEFAULT 1 NOT NULL,
  "closure_json" jsonb NOT NULL,
  "closure_digest" text NOT NULL,
  "snapshot_digest" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "execution_closures_version_chk" CHECK ("closure_version" = 1),
  CONSTRAINT "execution_closures_closure_digest_chk" CHECK ("closure_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "execution_closures_snapshot_digest_chk" CHECK ("snapshot_digest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "execution_closures_json_digest_chk" CHECK ("closure_json"->>'closureDigest' = "closure_digest"),
  CONSTRAINT "execution_closures_json_snapshot_digest_chk" CHECK ("closure_json"->>'snapshotDigest' = "snapshot_digest"),
  CONSTRAINT "execution_closures_snapshot_fkey" FOREIGN KEY ("snapshot_id", "workspace_id") REFERENCES "resolved_run_snapshots"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "execution_closures_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE RESTRICT ON UPDATE NO ACTION,
  CONSTRAINT "execution_closures_id_workspace_uidx" UNIQUE ("id", "workspace_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_closures_workspace_created_idx"
  ON "execution_closures" USING btree ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_closures_root_run_idx"
  ON "execution_closures" USING btree ("root_run_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_closures_snapshot_idx"
  ON "execution_closures" USING btree ("snapshot_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "execution_closures_digest_idx"
  ON "execution_closures" USING btree ("closure_digest");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "execution_closures_run_uidx"
  ON "execution_closures" USING btree ("run_id");
--> statement-breakpoint
ALTER TABLE "workflow_runs"
  ADD CONSTRAINT "workflow_runs_snapshot_fkey"
  FOREIGN KEY ("snapshot_id", "workspace_id") REFERENCES "resolved_run_snapshots"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
--> statement-breakpoint
ALTER TABLE "workflow_runs"
  ADD CONSTRAINT "workflow_runs_closure_fkey"
  FOREIGN KEY ("closure_id", "workspace_id") REFERENCES "execution_closures"("id", "workspace_id") ON DELETE RESTRICT ON UPDATE NO ACTION;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kitman_reject_immutable_execution_closure_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable execution closure record cannot be changed' USING ERRCODE = '55006';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS resolved_run_snapshots_immutable_trg ON "resolved_run_snapshots";
CREATE TRIGGER resolved_run_snapshots_immutable_trg
  BEFORE UPDATE OR DELETE ON "resolved_run_snapshots"
  FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_execution_closure_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS execution_closures_immutable_trg ON "execution_closures";
CREATE TRIGGER execution_closures_immutable_trg
  BEFORE UPDATE OR DELETE ON "execution_closures"
  FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_execution_closure_mutation();
