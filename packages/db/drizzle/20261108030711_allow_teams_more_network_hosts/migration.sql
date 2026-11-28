CREATE TABLE "network_hosts" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"repo_binding_id" text,
	"host" text NOT NULL,
	"added_by_actor_type" text NOT NULL,
	"added_by_actor_id" text NOT NULL,
	"added_at" timestamp NOT NULL,
	CONSTRAINT "network_hosts_one_scope_check" CHECK (num_nonnulls("team_id", "repo_binding_id") = 1)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_team_host_uidx" ON "network_hosts" ("team_id","host") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_repo_binding_host_uidx" ON "network_hosts" ("repo_binding_id","host") WHERE "repo_binding_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "network_hosts_workspace_idx" ON "network_hosts" ("workspace_id","host");--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;