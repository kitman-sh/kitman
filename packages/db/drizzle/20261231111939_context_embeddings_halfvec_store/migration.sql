DELETE FROM "context_embeddings";--> statement-breakpoint
CREATE TABLE "embedding_sources" (
	"workspace_id" text NOT NULL,
	"embedder_id" text,
	"source_type" text,
	"source_id" text,
	"parent_type" text NOT NULL,
	"parent_id" text NOT NULL,
	"owner_team_id" text,
	"status" text NOT NULL,
	"generation" bigint DEFAULT 1 NOT NULL,
	"content_hash" text,
	"error" text,
	"enqueued_at" timestamp DEFAULT now() NOT NULL,
	"embedded_at" timestamp,
	"lease_work_unit_id" text,
	CONSTRAINT "embedding_sources_pkey" PRIMARY KEY("embedder_id","source_type","source_id"),
	CONSTRAINT "embedding_sources_status_check" CHECK ("status" IN ('pending', 'active', 'stale', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "embedding_usage" (
	"workspace_id" text NOT NULL,
	"embedder_id" text,
	"day" date,
	"purpose" text,
	"requests" bigint DEFAULT 0 NOT NULL,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"unreported_requests" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "embedding_usage_pkey" PRIMARY KEY("embedder_id","day","purpose"),
	CONSTRAINT "embedding_usage_purpose_check" CHECK ("purpose" IN ('index', 'query'))
);
--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP CONSTRAINT "context_embeddings_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP CONSTRAINT "context_embeddings_task_fkey";--> statement-breakpoint
ALTER TABLE "context_embeddings" RENAME COLUMN "team_id" TO "owner_team_id";--> statement-breakpoint
DROP INDEX "context_embeddings_workspace_visibility_status_idx";--> statement-breakpoint
DROP INDEX "context_embeddings_task_status_idx";--> statement-breakpoint
DROP INDEX "context_embeddings_source_slice_version_uidx";--> statement-breakpoint
DROP INDEX "context_embeddings_vector_cosine_idx";--> statement-breakpoint
DROP INDEX "context_embeddings_team_status_idx";--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD COLUMN "embedder_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD COLUMN "parent_type" text NOT NULL;--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD COLUMN "parent_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD COLUMN "slicer_version" text NOT NULL;--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "task_id";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "source_version";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "status";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "visibility";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "content_text";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "embedding_model";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "embedding_version";--> statement-breakpoint
ALTER TABLE "context_embeddings" DROP COLUMN "metadata_json";--> statement-breakpoint
ALTER TABLE "context_embeddings" ALTER COLUMN "embedding" SET DATA TYPE halfvec USING "embedding"::halfvec;--> statement-breakpoint
CREATE UNIQUE INDEX "context_embeddings_embedder_source_slice_uidx" ON "context_embeddings" ("embedder_id","source_type","source_id","slice_id");--> statement-breakpoint
CREATE INDEX "context_embeddings_workspace_source_idx" ON "context_embeddings" ("workspace_id","source_type","source_id");--> statement-breakpoint
CREATE INDEX "embedding_sources_workspace_source_idx" ON "embedding_sources" ("workspace_id","source_type","source_id");--> statement-breakpoint
CREATE INDEX "embedding_sources_embedder_status_idx" ON "embedding_sources" ("embedder_id","status","enqueued_at");--> statement-breakpoint
CREATE INDEX "embedding_usage_workspace_day_idx" ON "embedding_usage" ("workspace_id","day");--> statement-breakpoint
ALTER TABLE "context_embeddings" ADD CONSTRAINT "context_embeddings_embedder_id_embedders_id_fkey" FOREIGN KEY ("embedder_id") REFERENCES "embedders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "embedding_sources" ADD CONSTRAINT "embedding_sources_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "embedding_sources" ADD CONSTRAINT "embedding_sources_embedder_id_embedders_id_fkey" FOREIGN KEY ("embedder_id") REFERENCES "embedders"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "embedding_sources" ADD CONSTRAINT "embedding_sources_owner_team_id_teams_id_fkey" FOREIGN KEY ("owner_team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD CONSTRAINT "embedding_usage_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "embedding_usage" ADD CONSTRAINT "embedding_usage_embedder_id_embedders_id_fkey" FOREIGN KEY ("embedder_id") REFERENCES "embedders"("id") ON DELETE CASCADE;