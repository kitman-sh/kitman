CREATE TABLE "marketplace_additions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"codebase_id" text,
	"item_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"change_request_number" text,
	"change_request_url" text,
	"status" text NOT NULL,
	"added_by_actor_type" text NOT NULL,
	"added_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "marketplace_additions_status_check" CHECK ("status" IN ('open', 'added', 'closed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_additions_workspace_open_uidx" ON "marketplace_additions" ("workspace_id","item_id") WHERE "status" = 'open' AND "codebase_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "marketplace_additions_codebase_open_uidx" ON "marketplace_additions" ("codebase_id","item_id") WHERE "status" = 'open' AND "codebase_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "marketplace_additions_workspace_idx" ON "marketplace_additions" ("workspace_id");--> statement-breakpoint
ALTER TABLE "marketplace_additions" ADD CONSTRAINT "marketplace_additions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "marketplace_additions" ADD CONSTRAINT "marketplace_additions_codebase_id_codebases_id_fkey" FOREIGN KEY ("codebase_id") REFERENCES "codebases"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "marketplace_additions" ADD CONSTRAINT "marketplace_additions_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;