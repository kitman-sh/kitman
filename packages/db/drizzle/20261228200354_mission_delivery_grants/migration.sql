CREATE TABLE "mission_delivery_grant_acts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"mission_id" text NOT NULL,
	"grant_id" text,
	"run_id" text,
	"step_key" text NOT NULL,
	"act" text NOT NULL,
	"outcome" text NOT NULL,
	"repo_binding_id" text,
	"change_request_id" text,
	"tag" text,
	"deploy_target" text,
	"revision" text,
	"detail" text,
	"acted_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mission_delivery_grant_acts_act_check" CHECK ("act" IN ('merge', 'tag', 'deploy')),
	CONSTRAINT "mission_delivery_grant_acts_outcome_check" CHECK ("outcome" IN ('started', 'merged', 'enqueued', 'evicted', 'tagged', 'deployed', 'published', 'rolled_back', 'failed', 'rollback_failed', 'export_failed', 'timed_out', 'refused'))
);
--> statement-breakpoint
CREATE TABLE "mission_delivery_grants" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"mission_id" text NOT NULL,
	"ceiling" text NOT NULL,
	"deploy_targets_json" jsonb DEFAULT '[]' NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revoked_reason" text,
	CONSTRAINT "mission_delivery_grants_ceiling_check" CHECK ("ceiling" IN ('merge', 'tag', 'deploy')),
	CONSTRAINT "mission_delivery_grants_deploy_targets_check" CHECK (("ceiling" = 'deploy') = (jsonb_array_length("deploy_targets_json") > 0))
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "evidence_json" jsonb;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "adopted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_delivery_grant_acts_step_uidx" ON "mission_delivery_grant_acts" ("run_id","step_key","act") WHERE "run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "mission_delivery_grant_acts_mission_idx" ON "mission_delivery_grant_acts" ("mission_id","acted_at" DESC,"id" DESC);--> statement-breakpoint
CREATE UNIQUE INDEX "mission_delivery_grants_active_uidx" ON "mission_delivery_grants" ("mission_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "mission_delivery_grant_acts" ADD CONSTRAINT "mission_delivery_grant_acts_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_delivery_grant_acts" ADD CONSTRAINT "mission_delivery_grant_acts_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_delivery_grant_acts" ADD CONSTRAINT "mission_delivery_grant_acts_kAUelMCuyCDr_fkey" FOREIGN KEY ("grant_id") REFERENCES "mission_delivery_grants"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_delivery_grant_acts" ADD CONSTRAINT "mission_delivery_grant_acts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_delivery_grant_acts" ADD CONSTRAINT "mission_delivery_grant_acts_OhdptgPmmWjf_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_delivery_grants" ADD CONSTRAINT "mission_delivery_grants_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_delivery_grants" ADD CONSTRAINT "mission_delivery_grants_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_delivery_grants" ADD CONSTRAINT "mission_delivery_grants_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_delivery_grants" ADD CONSTRAINT "mission_delivery_grants_revoked_by_user_id_users_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;