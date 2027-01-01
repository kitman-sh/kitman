CREATE TABLE "doc_sections" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"owner_team_id" text,
	"source_kind" text NOT NULL,
	"doc_key" text NOT NULL,
	"parent_type" text NOT NULL,
	"parent_id" text NOT NULL,
	"kit_id" text,
	"kit_version_id" text,
	"kitman_version" text,
	"title" text NOT NULL,
	"link" text NOT NULL,
	"body" text NOT NULL,
	"content_hash" text NOT NULL,
	"slicer_version" text NOT NULL,
	"search" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', "doc_sections"."title"), 'A') || to_tsvector('english', "doc_sections"."body")) STORED NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "doc_sections_source_kind_check" CHECK ("source_kind" IN ('guide', 'kit')),
	CONSTRAINT "doc_sections_source_owner_check" CHECK (("source_kind" = 'guide' AND "owner_team_id" IS NULL AND "kit_id" IS NULL AND "kit_version_id" IS NULL) OR ("source_kind" = 'kit' AND "kit_id" IS NOT NULL AND "kit_version_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "doc_sections_workspace_source_key_uidx" ON "doc_sections" ("workspace_id","source_kind","doc_key");--> statement-breakpoint
CREATE INDEX "doc_sections_workspace_owner_idx" ON "doc_sections" ("workspace_id","owner_team_id");--> statement-breakpoint
CREATE INDEX "doc_sections_kit_idx" ON "doc_sections" ("kit_id");--> statement-breakpoint
CREATE INDEX "doc_sections_kit_version_idx" ON "doc_sections" ("kit_version_id");--> statement-breakpoint
CREATE INDEX "doc_sections_parent_idx" ON "doc_sections" ("parent_type","parent_id");--> statement-breakpoint
CREATE INDEX "doc_sections_search_idx" ON "doc_sections" USING gin ("search");--> statement-breakpoint
ALTER TABLE "doc_sections" ADD CONSTRAINT "doc_sections_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_sections" ADD CONSTRAINT "doc_sections_owner_team_id_teams_id_fkey" FOREIGN KEY ("owner_team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_sections" ADD CONSTRAINT "doc_sections_kit_id_kits_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "doc_sections" ADD CONSTRAINT "doc_sections_kit_version_id_kit_versions_id_fkey" FOREIGN KEY ("kit_version_id") REFERENCES "kit_versions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "similar_clicks" DROP CONSTRAINT "similar_clicks_ref_kind_check", ADD CONSTRAINT "similar_clicks_ref_kind_check" CHECK ("ref_kind" IN ('task', 'memory', 'decision', 'run_output', 'review_finding', 'kitman_feedback', 'doc'));
--> statement-breakpoint
-- Deleting a Kit installation deletes its doc embeddings and tracking rows by (parent_type, parent_id).
CREATE TRIGGER "kits_delete_embeddings" AFTER DELETE ON "kits" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('kit');
--> statement-breakpoint
-- Deleting a doc_sections row (upgrade, removed guide, or Kit delete) deletes its doc embeddings and tracking rows.
CREATE OR REPLACE FUNCTION kitman_delete_doc_section_embeddings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "context_embeddings"
  WHERE "source_type" = 'doc' AND "source_id" = OLD."id";

  DELETE FROM "embedding_sources"
  WHERE "source_type" = 'doc' AND "source_id" = OLD."id";

  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "doc_sections_delete_embeddings" AFTER DELETE ON "doc_sections" FOR EACH ROW EXECUTE FUNCTION kitman_delete_doc_section_embeddings();