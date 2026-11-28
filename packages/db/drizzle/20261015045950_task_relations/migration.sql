CREATE TABLE "task_relations" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"task_id" text NOT NULL,
	"related_task_id" text NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_relations_kind_check" CHECK ("kind" IN ('blocks', 'related', 'duplicate')),
	CONSTRAINT "task_relations_not_self_check" CHECK ("task_id" <> "related_task_id")
);
--> statement-breakpoint
INSERT INTO "task_relations" ("id", "workspace_id", "kind", "task_id", "related_task_id", "created_by_actor_type", "created_by_actor_id", "created_at")
SELECT "id", "workspace_id", 'blocks', "blocking_task_id", "task_id", "created_by_actor_type", "created_by_actor_id", "created_at"
FROM "task_dependencies"
WHERE "blocking_task_id" <> "task_id";--> statement-breakpoint
DROP TABLE "task_dependencies";--> statement-breakpoint
CREATE INDEX "task_relations_task_idx" ON "task_relations" ("task_id");--> statement-breakpoint
CREATE INDEX "task_relations_related_task_idx" ON "task_relations" ("related_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_relations_edge_uidx" ON "task_relations" ("task_id","related_task_id","kind");--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_related_task_id_tasks_id_fkey" FOREIGN KEY ("related_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;