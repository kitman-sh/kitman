CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE "hosted_mcp_approvals"
  ADD COLUMN "safe_search_text" text DEFAULT '' NOT NULL;

UPDATE "hosted_mcp_approvals"
SET "safe_search_text" = concat_ws(' ', "workspace_id", "interaction_json"->>'operationName');

CREATE INDEX "hosted_mcp_approvals_safe_search_trgm_idx"
  ON "hosted_mcp_approvals" USING gin ("safe_search_text" gin_trgm_ops);
CREATE INDEX "proposals_approval_search_trgm_idx"
  ON "proposals" USING gin (((coalesce("title", '') || ' ' || coalesce("summary", '') || ' ' || coalesce("target_type", '') || ' ' || coalesce("target_id", '') || ' ' || coalesce("proposed_by_actor_type", '') || ' ' || coalesce("proposed_by_actor_id", '') || ' ' || coalesce("delegated_by_user_id", '') || ' ' || coalesce("approval_policy_json"->>'mode', ''))) gin_trgm_ops);
CREATE INDEX "workflow_changes_approval_search_trgm_idx"
  ON "workflow_changes" USING gin (((coalesce("summary", '') || ' ' || coalesce("rationale", '') || ' ' || coalesce("workflow_id", '') || ' ' || coalesce("kind", '') || ' ' || coalesce("proposed_by_actor_type", '') || ' ' || coalesce("proposed_by_actor_id", '') || ' ' || coalesce("delegated_by_user_id", '') || ' ' || coalesce("approval_policy_json"->>'mode', ''))) gin_trgm_ops);

CREATE TABLE "approval_queue_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "fingerprint" text NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "actor_digest" text NOT NULL,
  "completeness_json" jsonb NOT NULL,
  "actionable_count" integer NOT NULL,
  "actionable_confidence" text NOT NULL,
  "created_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  CONSTRAINT "approval_queue_snapshots_actionable_count_check" CHECK ("actionable_count" >= 0),
  CONSTRAINT "approval_queue_snapshots_confidence_check" CHECK ("actionable_confidence" IN ('exact', 'lower_bound'))
);
CREATE INDEX "approval_queue_snapshots_scope_created_idx"
  ON "approval_queue_snapshots" ("workspace_id", "project_id", "actor_digest", "created_at");
CREATE INDEX "approval_queue_snapshots_expiry_idx" ON "approval_queue_snapshots" ("expires_at");

CREATE TABLE "approval_queue_snapshot_items" (
  "snapshot_id" text NOT NULL REFERENCES "approval_queue_snapshots"("id") ON DELETE CASCADE,
  "ordinal" integer NOT NULL,
  "item_json" jsonb NOT NULL,
  CONSTRAINT "approval_queue_snapshot_items_pkey" PRIMARY KEY ("snapshot_id", "ordinal"),
  CONSTRAINT "approval_queue_snapshot_items_ordinal_check" CHECK ("ordinal" >= 0)
);
CREATE INDEX "approval_queue_snapshot_items_page_idx"
  ON "approval_queue_snapshot_items" ("snapshot_id", "ordinal");
