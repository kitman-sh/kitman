ALTER TABLE "network_hosts" ADD COLUMN "effect" text DEFAULT 'allow' NOT NULL;--> statement-breakpoint
DROP INDEX "network_hosts_team_host_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_team_host_uidx" ON "network_hosts" ("team_id","host","effect") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "network_hosts_repo_binding_host_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_repo_binding_host_uidx" ON "network_hosts" ("repo_binding_id","host","effect") WHERE "repo_binding_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_workspace_host_uidx" ON "network_hosts" ("workspace_id","host","effect") WHERE "team_id" IS NULL AND "repo_binding_id" IS NULL;--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_effect_check" CHECK ("effect" = 'allow' OR ("effect" = 'block' AND "repo_binding_id" IS NULL));--> statement-breakpoint
ALTER TABLE "network_hosts" DROP CONSTRAINT "network_hosts_one_scope_check", ADD CONSTRAINT "network_hosts_one_scope_check" CHECK (num_nonnulls("team_id", "repo_binding_id") <= 1);