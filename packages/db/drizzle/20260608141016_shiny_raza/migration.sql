CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE TABLE "context_embeddings" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"task_id" text,
	"source_type" text NOT NULL,
	"source_id" text NOT NULL,
	"source_version" text NOT NULL,
	"slice_kind" text NOT NULL,
	"slice_id" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"visibility" text DEFAULT 'project' NOT NULL,
	"content_text" text NOT NULL,
	"content_hash" text NOT NULL,
	"embedding_model" text NOT NULL,
	"embedding_version" text NOT NULL,
	"embedding" vector(1536) NOT NULL,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "context_embeddings_workspace_visibility_status_idx" ON "context_embeddings" ("workspace_id","visibility","status","created_at","id");--> statement-breakpoint
CREATE INDEX "context_embeddings_project_status_idx" ON "context_embeddings" ("project_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "context_embeddings_task_status_idx" ON "context_embeddings" ("task_id","status","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "context_embeddings_source_slice_version_uidx" ON "context_embeddings" ("workspace_id","source_type","source_id","slice_id","source_version","embedding_model","embedding_version");--> statement-breakpoint
CREATE INDEX "context_embeddings_vector_cosine_idx" ON "context_embeddings" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;
