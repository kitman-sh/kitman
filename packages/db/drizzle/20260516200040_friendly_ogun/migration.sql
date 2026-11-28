CREATE TABLE "work_session_updates" (
	"id" text PRIMARY KEY,
	"session_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"kind" text NOT NULL,
	"content" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_sessions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"actor_name" text,
	"delegated_by_user_id" text,
	"agent_name" text,
	"status" text DEFAULT 'active' NOT NULL,
	"summary" text,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "work_session_updates_session_id_idx" ON "work_session_updates" ("session_id");--> statement-breakpoint
CREATE INDEX "work_session_updates_work_item_id_idx" ON "work_session_updates" ("work_item_id");--> statement-breakpoint
CREATE INDEX "work_session_updates_kind_idx" ON "work_session_updates" ("kind");--> statement-breakpoint
CREATE INDEX "work_sessions_workspace_id_idx" ON "work_sessions" ("workspace_id");--> statement-breakpoint
CREATE INDEX "work_sessions_project_id_idx" ON "work_sessions" ("project_id");--> statement-breakpoint
CREATE INDEX "work_sessions_work_item_id_idx" ON "work_sessions" ("work_item_id");--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD CONSTRAINT "work_session_updates_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD CONSTRAINT "work_session_updates_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;
