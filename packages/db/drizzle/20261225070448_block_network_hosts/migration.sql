ALTER TABLE "network_hosts" ADD COLUMN "effect" text DEFAULT 'allow' NOT NULL;--> statement-breakpoint
ALTER TABLE "network_hosts" ALTER COLUMN "team_id" DROP NOT NULL;--> statement-breakpoint
DROP INDEX "network_hosts_team_host_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_team_host_uidx" ON "network_hosts" ("team_id","host","effect");--> statement-breakpoint
CREATE UNIQUE INDEX "network_hosts_workspace_host_uidx" ON "network_hosts" ("workspace_id","host","effect") WHERE "team_id" IS NULL;--> statement-breakpoint
ALTER TABLE "network_hosts" ADD CONSTRAINT "network_hosts_effect_check" CHECK ("effect" IN ('allow', 'block'));