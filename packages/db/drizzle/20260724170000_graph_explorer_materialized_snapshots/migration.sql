CREATE TABLE "graph_explorer_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL,
  "actor_scope" text NOT NULL,
  "mode" text NOT NULL,
  "selected_task_id" text,
  "pages_json" jsonb NOT NULL,
  "created_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  CONSTRAINT "graph_explorer_snapshots_project_id_projects_id_fk"
    FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE,
  CONSTRAINT "graph_explorer_snapshots_pages_bounded_check"
    CHECK (jsonb_typeof("pages_json") = 'array' AND jsonb_array_length("pages_json") BETWEEN 1 AND 100)
);

CREATE INDEX "graph_explorer_snapshots_project_expiry_idx"
ON "graph_explorer_snapshots" ("project_id", "expires_at");

CREATE INDEX "graph_explorer_snapshots_expiry_idx"
ON "graph_explorer_snapshots" ("expires_at");
