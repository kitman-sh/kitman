CREATE TABLE "work_item_assets" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"session_id" text,
	"storage_provider" text DEFAULT 's3' NOT NULL,
	"bucket" text NOT NULL,
	"object_key" text NOT NULL,
	"filename" text NOT NULL,
	"content_type" text NOT NULL,
	"byte_size" integer NOT NULL,
	"checksum_sha256" text NOT NULL,
	"description" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "work_item_assets_work_item_status_created_idx" ON "work_item_assets" ("work_item_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "work_item_assets_session_id_idx" ON "work_item_assets" ("session_id");--> statement-breakpoint
CREATE INDEX "work_item_assets_workspace_status_idx" ON "work_item_assets" ("workspace_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "work_item_assets_bucket_object_key_uidx" ON "work_item_assets" ("bucket","object_key");--> statement-breakpoint
ALTER TABLE "work_item_assets" ADD CONSTRAINT "work_item_assets_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_assets" ADD CONSTRAINT "work_item_assets_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_item_assets" ADD CONSTRAINT "work_item_assets_session_id_work_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "work_sessions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "work_item_assets" ADD CONSTRAINT "work_item_assets_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;
