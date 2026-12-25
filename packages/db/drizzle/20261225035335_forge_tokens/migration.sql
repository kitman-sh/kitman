CREATE TABLE "forge_tokens" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"connection_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"runner_id" text NOT NULL,
	"work_unit_id" text,
	"lease_id" text,
	"purpose" text NOT NULL,
	"external_id" text NOT NULL,
	"encrypted_token_json" jsonb NOT NULL,
	"expires_at" timestamp NOT NULL,
	"revoke_tried_at" timestamp,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "forge_tokens_work_unit_idx" ON "forge_tokens" ("work_unit_id");--> statement-breakpoint
CREATE INDEX "forge_tokens_runner_idx" ON "forge_tokens" ("runner_id","repo_binding_id");--> statement-breakpoint
ALTER TABLE "forge_tokens" ADD CONSTRAINT "forge_tokens_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "forge_tokens" ADD CONSTRAINT "forge_tokens_connection_id_integrations_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "integrations"("id") ON DELETE CASCADE;