CREATE TABLE "repo_tokens" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"purpose" text NOT NULL,
	"ciphertext" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"key_id" text NOT NULL,
	"entered_by_user_id" text NOT NULL,
	"entered_at" timestamp NOT NULL,
	"ends_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "makes_runner_tokens" boolean;--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "runner_token_notice_due" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "runner_token_grace_ends_at" timestamp;--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD COLUMN "runner_fetch_token_refused_at" timestamp;--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD COLUMN "runner_push_token_refused_at" timestamp;--> statement-breakpoint
CREATE UNIQUE INDEX "repo_tokens_repository_purpose_uidx" ON "repo_tokens" ("repo_binding_id","purpose");--> statement-breakpoint
CREATE INDEX "repo_tokens_workspace_idx" ON "repo_tokens" ("workspace_id");--> statement-breakpoint
CREATE INDEX "repo_tokens_connection_idx" ON "repo_tokens" ("connection_id");--> statement-breakpoint
ALTER TABLE "repo_tokens" ADD CONSTRAINT "repo_tokens_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repo_tokens" ADD CONSTRAINT "repo_tokens_connection_id_integrations_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "integrations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "repo_tokens" ADD CONSTRAINT "repo_tokens_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
-- A connection already in use keeps its own token for Runners until its people were told and 30 days have passed.
UPDATE "integrations" SET "runner_token_notice_due" = true WHERE "provider" = 'gitlab' AND "status" <> 'disconnected';
