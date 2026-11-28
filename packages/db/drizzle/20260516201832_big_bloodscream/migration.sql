CREATE TABLE "context_packs" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"work_item_id" text NOT NULL,
	"mode" text NOT NULL,
	"content_markdown" text NOT NULL,
	"included_kit_ids_json" jsonb DEFAULT '[]' NOT NULL,
	"included_memory_ids_json" jsonb DEFAULT '[]' NOT NULL,
	"included_session_ids_json" jsonb DEFAULT '[]' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "context_packs_work_item_mode_created_idx" ON "context_packs" ("work_item_id","mode","created_at","id");--> statement-breakpoint
CREATE INDEX "context_packs_project_id_idx" ON "context_packs" ("project_id");--> statement-breakpoint
ALTER TABLE "context_packs" ADD CONSTRAINT "context_packs_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_packs" ADD CONSTRAINT "context_packs_work_item_id_work_items_id_fkey" FOREIGN KEY ("work_item_id") REFERENCES "work_items"("id") ON DELETE CASCADE;
