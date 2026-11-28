CREATE TABLE "task_archive_search_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text NOT NULL,
  "actor_scope" text NOT NULL,
  "query_digest" text NOT NULL,
  "signing_secret" text NOT NULL,
  "item_count" integer NOT NULL,
  "created_at" timestamp NOT NULL,
  "expires_at" timestamp NOT NULL,
  CONSTRAINT "task_archive_search_snapshots_item_count_check" CHECK ("item_count" BETWEEN 0 AND 10000),
  CONSTRAINT "task_archive_search_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "task_archive_search_snapshots_project_expiry_idx" ON "task_archive_search_snapshots" ("project_id", "expires_at");
--> statement-breakpoint
CREATE INDEX "task_archive_search_snapshots_expiry_idx" ON "task_archive_search_snapshots" ("expires_at");
--> statement-breakpoint
CREATE TABLE "task_archive_search_snapshot_items" (
  "snapshot_id" text NOT NULL,
  "ordinal" integer NOT NULL,
  "task_id" text NOT NULL,
  "item_json" jsonb NOT NULL,
  CONSTRAINT "task_archive_search_snapshot_items_ordinal_uidx" UNIQUE ("snapshot_id", "ordinal"),
  CONSTRAINT "task_archive_search_snapshot_items_task_uidx" UNIQUE ("snapshot_id", "task_id"),
  CONSTRAINT "task_archive_search_snapshot_items_ordinal_check" CHECK ("ordinal" BETWEEN 0 AND 9999),
  CONSTRAINT "task_archive_search_snapshot_items_snapshot_id_task_archive_search_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "task_archive_search_snapshots"("id") ON DELETE CASCADE
);
