CREATE TABLE "workspace_policy_kit_backfill_outcomes" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"backfill_id" text NOT NULL,
	"project_id" text NOT NULL,
	"project_name" text NOT NULL,
	"preview_kind" text NOT NULL,
	"apply_status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_message" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_policy_kit_backfill_outcomes_preview_kind_check" CHECK ("preview_kind" IN ('affected', 'unchanged', 'opted_out', 'inaccessible', 'conflict')),
	CONSTRAINT "workspace_policy_kit_backfill_outcomes_apply_status_check" CHECK ("apply_status" IN ('pending', 'applied', 'skipped', 'conflict', 'retryable_failure', 'cancelled')),
	CONSTRAINT "workspace_policy_kit_backfill_outcomes_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "workspace_policy_kit_backfills" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"policy_revision" integer NOT NULL,
	"policy_snapshot_json" jsonb NOT NULL,
	"preview_token" text NOT NULL,
	"state" text DEFAULT 'previewed' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"cancelled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_policy_kit_backfills_revision_check" CHECK ("policy_revision" >= 0),
	CONSTRAINT "workspace_policy_kit_backfills_state_check" CHECK ("state" IN ('previewed', 'running', 'partial', 'completed', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_policy_kit_backfill_outcomes_batch_project_uidx" ON "workspace_policy_kit_backfill_outcomes" ("backfill_id","project_id");--> statement-breakpoint
CREATE INDEX "workspace_policy_kit_backfill_outcomes_batch_id_idx" ON "workspace_policy_kit_backfill_outcomes" ("backfill_id","id");--> statement-breakpoint
CREATE INDEX "workspace_policy_kit_backfills_workspace_created_idx" ON "workspace_policy_kit_backfills" ("workspace_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_policy_kit_backfills_preview_token_uidx" ON "workspace_policy_kit_backfills" ("preview_token");--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" ADD CONSTRAINT "workspace_policy_kit_backfill_outcomes_32FuX5OgM0RH_fkey" FOREIGN KEY ("backfill_id") REFERENCES "workspace_policy_kit_backfills"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_policy_kit_backfill_outcomes" ADD CONSTRAINT "workspace_policy_kit_backfill_outcomes_project_workspace_fkey" FOREIGN KEY ("project_id","workspace_id") REFERENCES "projects"("id","workspace_id") ON DELETE CASCADE;