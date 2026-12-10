CREATE TABLE "mission_pm_post_grants" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"mission_id" text NOT NULL,
	"granted_by_user_id" text NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by_user_id" text,
	"revoked_reason" text
);
--> statement-breakpoint
ALTER TABLE "mission_updates" ADD COLUMN "auto_post_grant_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_pm_post_grants_active_uidx" ON "mission_pm_post_grants" ("mission_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "mission_pm_post_grants" ADD CONSTRAINT "mission_pm_post_grants_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_pm_post_grants" ADD CONSTRAINT "mission_pm_post_grants_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_pm_post_grants" ADD CONSTRAINT "mission_pm_post_grants_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mission_pm_post_grants" ADD CONSTRAINT "mission_pm_post_grants_revoked_by_user_id_users_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "mission_updates" ADD CONSTRAINT "mission_updates_ouBckbUWtMpH_fkey" FOREIGN KEY ("auto_post_grant_id") REFERENCES "mission_pm_post_grants"("id") ON DELETE SET NULL;