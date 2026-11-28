-- Hosted MCP approval metadata is shared across API handlers and replicas.
-- Continuations remain owned by the live MCP session; this table is the durable
-- discovery/decision boundary and never stores raw Code Mode source or results.
CREATE TABLE IF NOT EXISTS "hosted_mcp_approvals" (
  "execution_id" text PRIMARY KEY,
  "workspace_id" text NOT NULL,
  "approval_actor_key" text NOT NULL,
  "owner_digest" text NOT NULL,
  "status" text NOT NULL,
  "interaction_json" jsonb NOT NULL,
  "decision_action" text,
  "decided_by_actor_key" text,
  "decided_at" timestamp,
  "created_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  "updated_at" timestamp NOT NULL,
  CONSTRAINT "hosted_mcp_approvals_status_check" CHECK ("status" IN ('waiting_for_interaction', 'accepted', 'rejected', 'settled', 'unknown', 'expired')),
  CONSTRAINT "hosted_mcp_approvals_decision_action_check" CHECK ("decision_action" IS NULL OR "decision_action" IN ('accept', 'reject', 'decline', 'cancel'))
);
CREATE INDEX IF NOT EXISTS "hosted_mcp_approvals_workspace_status_idx"
  ON "hosted_mcp_approvals" ("workspace_id", "status", "created_at");
CREATE INDEX IF NOT EXISTS "hosted_mcp_approvals_actor_status_idx"
  ON "hosted_mcp_approvals" ("approval_actor_key", "status", "created_at");
CREATE INDEX IF NOT EXISTS "hosted_mcp_approvals_expiry_idx"
  ON "hosted_mcp_approvals" ("status", "expires_at");
