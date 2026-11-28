CREATE TABLE "saved_views" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"scope_kind" text NOT NULL,
	"scope_user_id" text,
	"scope_team_id" text,
	"query_json" jsonb NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saved_views_name_check" CHECK (char_length("name") BETWEEN 1 AND 80),
	CONSTRAINT "saved_views_scope_check" CHECK (("scope_kind" = 'personal' AND "scope_user_id" IS NOT NULL AND "scope_team_id" IS NULL)
        OR ("scope_kind" = 'team' AND "scope_team_id" IS NOT NULL AND "scope_user_id" IS NULL)
        OR ("scope_kind" = 'workspace' AND "scope_user_id" IS NULL AND "scope_team_id" IS NULL))
);
--> statement-breakpoint
CREATE INDEX "saved_views_workspace_idx" ON "saved_views" ("workspace_id");--> statement-breakpoint
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_scope_user_id_users_id_fkey" FOREIGN KEY ("scope_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_views" ADD CONSTRAINT "saved_views_scope_team_id_teams_id_fkey" FOREIGN KEY ("scope_team_id") REFERENCES "teams"("id") ON DELETE CASCADE;