CREATE TABLE "work_item_links" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"kind" text NOT NULL,
	"url" text NOT NULL,
	"title" text,
	"provider" text,
	"external_id" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_item_thread_entries" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"session_id" text,
	"reply_to_entry_id" text,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_items" ADD COLUMN "assigned_agent_identity_id" text;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD COLUMN "agent_identity_id" text;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD COLUMN "runtime_metadata_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD COLUMN "model_metadata_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
CREATE INDEX "work_item_links_work_item_id_idx" ON "work_item_links" ("work_item_id");--> statement-breakpoint
CREATE INDEX "work_item_links_provider_external_idx" ON "work_item_links" ("provider","external_id");--> statement-breakpoint
CREATE INDEX "work_item_thread_entries_work_item_created_idx" ON "work_item_thread_entries" ("work_item_id","created_at","id");--> statement-breakpoint
CREATE INDEX "work_item_thread_entries_session_id_idx" ON "work_item_thread_entries" ("session_id");--> statement-breakpoint
CREATE INDEX "work_item_thread_entries_kind_idx" ON "work_item_thread_entries" ("kind");--> statement-breakpoint
CREATE INDEX "work_item_thread_entries_reply_to_entry_id_idx" ON "work_item_thread_entries" ("reply_to_entry_id");--> statement-breakpoint
CREATE INDEX "work_items_assigned_agent_identity_id_idx" ON "work_items" ("assigned_agent_identity_id");--> statement-breakpoint
CREATE INDEX "work_sessions_agent_identity_id_idx" ON "work_sessions" ("agent_identity_id");--> statement-breakpoint
ALTER TABLE "work_item_links" ADD CONSTRAINT "work_item_links_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_links" ADD CONSTRAINT "work_item_links_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_links" ADD CONSTRAINT "work_item_links_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_thread_entries" ADD CONSTRAINT "work_item_thread_entries_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_thread_entries" ADD CONSTRAINT "work_item_thread_entries_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_thread_entries" ADD CONSTRAINT "work_item_thread_entries_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "work_item_thread_entries" ADD CONSTRAINT "work_item_thread_entries_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;