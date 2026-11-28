CREATE TABLE "task_members" (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "role" text NOT NULL,
  "capabilities_json" jsonb NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "task_members_role_check"
    CHECK ("role" IN ('participant', 'watcher', 'decision_maker')),
  CONSTRAINT "task_members_capabilities_check"
    CHECK (jsonb_typeof("capabilities_json") = 'array' AND jsonb_array_length("capabilities_json") BETWEEN 1 AND 5),
  CONSTRAINT "task_members_task_workspace_fkey"
    FOREIGN KEY ("task_id", "workspace_id") REFERENCES "tasks"("id", "workspace_id") ON DELETE CASCADE
);

CREATE INDEX "task_members_task_id_idx" ON "task_members" ("task_id");
CREATE INDEX "task_members_workspace_user_idx" ON "task_members" ("workspace_id", "user_id");
CREATE UNIQUE INDEX "task_members_task_user_uidx" ON "task_members" ("task_id", "user_id");

CREATE TABLE "task_loop_bindings" (
  "id" text PRIMARY KEY NOT NULL,
  "task_id" text NOT NULL REFERENCES "tasks"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL,
  "project_id" text NOT NULL REFERENCES "projects"("id") ON DELETE CASCADE,
  "loop_id" text NOT NULL REFERENCES "loops"("id") ON DELETE RESTRICT,
  "loop_version_id" text NOT NULL REFERENCES "loop_versions"("id") ON DELETE RESTRICT,
  "configuration_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_by_actor_type" text NOT NULL,
  "created_by_actor_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "task_loop_bindings_status_check" CHECK ("status" IN ('active', 'disabled')),
  CONSTRAINT "task_loop_bindings_configuration_object_check" CHECK (jsonb_typeof("configuration_json") = 'object'),
  CONSTRAINT "task_loop_bindings_task_project_fkey"
    FOREIGN KEY ("task_id", "project_id") REFERENCES "tasks"("id", "project_id") ON DELETE CASCADE,
  CONSTRAINT "task_loop_bindings_task_workspace_fkey"
    FOREIGN KEY ("task_id", "workspace_id") REFERENCES "tasks"("id", "workspace_id") ON DELETE CASCADE,
  CONSTRAINT "task_loop_bindings_loop_version_fkey"
    FOREIGN KEY ("loop_version_id", "loop_id") REFERENCES "loop_versions"("id", "loop_id") ON DELETE RESTRICT
);

CREATE INDEX "task_loop_bindings_task_status_idx" ON "task_loop_bindings" ("task_id", "status");
CREATE INDEX "task_loop_bindings_loop_version_idx" ON "task_loop_bindings" ("loop_id", "loop_version_id");
CREATE UNIQUE INDEX "task_loop_bindings_active_task_uidx"
  ON "task_loop_bindings" ("task_id") WHERE "status" = 'active';
