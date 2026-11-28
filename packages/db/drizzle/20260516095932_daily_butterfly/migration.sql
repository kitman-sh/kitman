CREATE TABLE "integrations" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"provider" text DEFAULT 'trello' NOT NULL,
	"status" text DEFAULT 'connected' NOT NULL,
	"encrypted_credentials_json" jsonb,
	"settings_json" jsonb DEFAULT '{}' NOT NULL,
	"connected_at" timestamp,
	"disconnected_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sync_runs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"integration_id" text,
	"project_id" text,
	"provider" text DEFAULT 'trello' NOT NULL,
	"status" text NOT NULL,
	"trello_board_id" text,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"summary_json" jsonb DEFAULT '{}' NOT NULL,
	"warnings_json" jsonb DEFAULT '[]' NOT NULL,
	"error_json" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trello_boards" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"integration_id" text,
	"project_id" text NOT NULL,
	"trello_board_id" text NOT NULL,
	"name" text NOT NULL,
	"url" text,
	"list_status_mapping_json" jsonb DEFAULT '{}' NOT NULL,
	"recurring_sync_enabled" boolean DEFAULT true NOT NULL,
	"last_synced_at" timestamp,
	"next_sync_due_at" timestamp,
	"workflow_execution_id" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "trello_card_links" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"trello_board_id" text NOT NULL,
	"trello_card_id" text NOT NULL,
	"trello_list_id" text,
	"trello_card_url" text,
	"trello_updated_at" timestamp,
	"source_state" text DEFAULT 'active' NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "integrations_workspace_id_idx" ON "integrations" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integrations_workspace_provider_uidx" ON "integrations" ("workspace_id","provider");--> statement-breakpoint
CREATE INDEX "sync_runs_workspace_id_idx" ON "sync_runs" ("workspace_id");--> statement-breakpoint
CREATE INDEX "sync_runs_integration_id_idx" ON "sync_runs" ("integration_id");--> statement-breakpoint
CREATE INDEX "sync_runs_project_id_idx" ON "sync_runs" ("project_id");--> statement-breakpoint
CREATE INDEX "sync_runs_board_id_idx" ON "sync_runs" ("trello_board_id");--> statement-breakpoint
CREATE INDEX "sync_runs_status_idx" ON "sync_runs" ("status");--> statement-breakpoint
CREATE INDEX "trello_boards_workspace_id_idx" ON "trello_boards" ("workspace_id");--> statement-breakpoint
CREATE INDEX "trello_boards_project_id_idx" ON "trello_boards" ("project_id");--> statement-breakpoint
CREATE INDEX "trello_boards_integration_id_idx" ON "trello_boards" ("integration_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trello_boards_workspace_board_uidx" ON "trello_boards" ("workspace_id","trello_board_id");--> statement-breakpoint
CREATE INDEX "trello_card_links_project_id_idx" ON "trello_card_links" ("project_id");--> statement-breakpoint
CREATE INDEX "trello_card_links_work_item_id_idx" ON "trello_card_links" ("work_item_id");--> statement-breakpoint
CREATE INDEX "trello_card_links_board_id_idx" ON "trello_card_links" ("trello_board_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trello_card_links_workspace_card_uidx" ON "trello_card_links" ("workspace_id","trello_card_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_items_source_uidx" ON "work_items" ("workspace_id","project_id","source_type","source_external_id");--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_integration_id_integrations_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "sync_runs" ADD CONSTRAINT "sync_runs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "trello_boards" ADD CONSTRAINT "trello_boards_integration_id_integrations_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "trello_boards" ADD CONSTRAINT "trello_boards_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "trello_card_links" ADD CONSTRAINT "trello_card_links_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "trello_card_links" ADD CONSTRAINT "trello_card_links_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;
