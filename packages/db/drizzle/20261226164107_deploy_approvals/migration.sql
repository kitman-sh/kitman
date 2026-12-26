CREATE TABLE "deploy_approvals" (
	"repo_binding_id" text,
	"target" text,
	"workspace_id" text NOT NULL,
	"tag" text NOT NULL,
	"revision" text NOT NULL,
	"files_json" jsonb NOT NULL,
	"verification_id" text NOT NULL,
	"question_id" text NOT NULL,
	"approved_by_user_id" text NOT NULL,
	"approved_at" timestamp NOT NULL,
	CONSTRAINT "deploy_approvals_pkey" PRIMARY KEY("repo_binding_id","target")
);
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "approves_deploy_id" text;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "approves_deploy_files_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "deploy_files_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_secret_deliveries" ADD COLUMN "deploy_repo_binding_id" text;--> statement-breakpoint
ALTER TABLE "run_secret_deliveries" ADD COLUMN "deploy_target" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD COLUMN "deploy_repo_binding_id" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD COLUMN "deploy_target" text;--> statement-breakpoint
DROP INDEX "secrets_workspace_name_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_workspace_name_uidx" ON "secrets" ("workspace_id","name") WHERE "team_id" IS NULL AND "deploy_target" IS NULL;--> statement-breakpoint
DROP INDEX "secrets_team_name_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_team_name_uidx" ON "secrets" ("team_id","name") WHERE "team_id" IS NOT NULL AND "deploy_target" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "questions_open_deploy_approval_uidx" ON "questions" ("approves_deploy_id") WHERE "status" = 'open' AND "approves_deploy_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_workspace_deploy_name_uidx" ON "secrets" ("deploy_repo_binding_id","deploy_target","name") WHERE "team_id" IS NULL AND "deploy_target" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_team_deploy_name_uidx" ON "secrets" ("deploy_repo_binding_id","deploy_target","team_id","name") WHERE "team_id" IS NOT NULL AND "deploy_target" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "deploy_approvals" ADD CONSTRAINT "deploy_approvals_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_deploy_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("deploy_repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_deploy_target_check" CHECK (("deploy_repo_binding_id" IS NULL) = ("deploy_target" IS NULL));--> statement-breakpoint
CREATE TRIGGER "deploy_approvals_workspace_fence" BEFORE INSERT ON "deploy_approvals" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
