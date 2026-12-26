ALTER TABLE "network_hosts" ADD COLUMN "run_id" text;--> statement-breakpoint
DROP INDEX "network_hosts_workspace_host_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_workspace_host_uidx" ON "network_hosts" ("workspace_id","host","effect") WHERE "team_id" IS NULL AND "run_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_run_host_uidx" ON "network_hosts" ("run_id","host");--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_one_level_check" CHECK (num_nonnulls("team_id", "run_id") <= 1);--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_run_allows_check" CHECK ("run_id" IS NULL OR "effect" = 'allow');