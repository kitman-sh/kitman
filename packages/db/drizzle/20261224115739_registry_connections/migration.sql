CREATE TABLE "registry_connections" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"path_prefix" text,
	"username" text NOT NULL,
	"ciphertext" text NOT NULL,
	"wrapped_key" text NOT NULL,
	"key_id" text NOT NULL,
	"set_by_actor_type" text NOT NULL,
	"set_by_actor_id" text NOT NULL,
	"set_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "registry_connections_workspace_name_uidx" ON "registry_connections" ("workspace_id","name") WHERE "team_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "registry_connections_team_name_uidx" ON "registry_connections" ("team_id","name") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "registry_connections_workspace_team_name_idx" ON "registry_connections" ("workspace_id","team_id","name");--> statement-breakpoint
ALTER TABLE "registry_connections" ADD CONSTRAINT "registry_connections_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "registry_connections" ADD CONSTRAINT "registry_connections_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;