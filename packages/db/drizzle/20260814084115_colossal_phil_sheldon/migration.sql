DROP INDEX "integrations_workspace_provider_uidx";--> statement-breakpoint
ALTER TABLE "integrations" ADD COLUMN "connection_key" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integrations_workspace_provider_key_uidx" ON "integrations" ("workspace_id","provider","connection_key");