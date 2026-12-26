DROP TRIGGER IF EXISTS "kitman_repository_settings_frozen" ON "network_hosts";--> statement-breakpoint
DELETE FROM "network_hosts" WHERE "repo_binding_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "network_hosts" DROP CONSTRAINT "network_hosts_repo_binding_id_repo_bindings_id_fkey";--> statement-breakpoint
DROP TABLE "approved_verifications";--> statement-breakpoint
DROP TABLE "standing_constraints";--> statement-breakpoint
DROP FUNCTION IF EXISTS "kitman_repository_settings_frozen"();--> statement-breakpoint
ALTER TABLE "network_hosts" DROP CONSTRAINT "network_hosts_one_scope_check";--> statement-breakpoint
DROP INDEX "network_hosts_repo_binding_host_uidx";--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "profile_checks_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "profile_branch" text;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "profile_revision" text;--> statement-breakpoint
ALTER TABLE "questions" DROP COLUMN "suggested_verification_json";--> statement-breakpoint
ALTER TABLE "network_hosts" DROP COLUMN "repo_binding_id";--> statement-breakpoint
ALTER TABLE "network_hosts" ALTER COLUMN "team_id" SET NOT NULL;--> statement-breakpoint
DROP INDEX "network_hosts_team_host_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_team_host_uidx" ON "network_hosts" ("team_id","host");--> statement-breakpoint
CREATE INDEX "run_verifications_repo_profile_idx" ON "run_verifications" ("repo_binding_id","created_at") WHERE "profile_checks_json" IS NOT NULL;