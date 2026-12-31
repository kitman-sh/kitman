CREATE INDEX "context_embeddings_parent_idx" ON "context_embeddings" ("parent_type","parent_id");--> statement-breakpoint
CREATE INDEX "embedding_sources_parent_idx" ON "embedding_sources" ("parent_type","parent_id");
--> statement-breakpoint
-- Deleting a source row deletes its stored vectors and tracking rows by (parent_type, parent_id).
CREATE OR REPLACE FUNCTION kitman_delete_parent_embeddings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "context_embeddings"
  WHERE "parent_type" = TG_ARGV[0] AND "parent_id" = OLD."id";

  DELETE FROM "embedding_sources"
  WHERE "parent_type" = TG_ARGV[0] AND "parent_id" = OLD."id";

  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tasks_delete_embeddings" AFTER DELETE ON "tasks" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('task');
--> statement-breakpoint
CREATE TRIGGER "memories_delete_embeddings" AFTER DELETE ON "memories" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('memory');
--> statement-breakpoint
CREATE TRIGGER "decisions_delete_embeddings" AFTER DELETE ON "decisions" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('decision');
--> statement-breakpoint
CREATE TRIGGER "run_artifacts_delete_embeddings" AFTER DELETE ON "run_artifacts" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('run_artifact');
--> statement-breakpoint
CREATE TRIGGER "kitman_feedback_delete_embeddings" AFTER DELETE ON "kitman_feedback" FOR EACH ROW EXECUTE FUNCTION kitman_delete_parent_embeddings('kitman_feedback');
