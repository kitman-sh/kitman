CREATE TABLE "labels" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"description" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "labels_name_check" CHECK (char_length("name") BETWEEN 1 AND 60)
);
--> statement-breakpoint
CREATE TABLE "task_labels" (
	"task_id" text,
	"label_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_labels_pkey" PRIMARY KEY("task_id","label_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "labels_workspace_name_uidx" ON "labels" ("workspace_id",lower("name"));--> statement-breakpoint
CREATE INDEX "task_labels_label_idx" ON "task_labels" ("label_id");--> statement-breakpoint
ALTER TABLE "labels" ADD CONSTRAINT "labels_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_labels" ADD CONSTRAINT "task_labels_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_labels" ADD CONSTRAINT "task_labels_label_id_labels_id_fkey" FOREIGN KEY ("label_id") REFERENCES "labels"("id") ON DELETE CASCADE;--> statement-breakpoint
WITH named AS (
	SELECT DISTINCT ON (tasks.workspace_id, lower(left(btrim(label.name), 60)))
		tasks.workspace_id, left(btrim(label.name), 60) AS name
	FROM tasks
	JOIN organizations ON organizations.id = tasks.workspace_id
	CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(tasks.labels_json) = 'array' THEN tasks.labels_json ELSE '[]' END) WITH ORDINALITY AS label(name, position)
	WHERE btrim(label.name) <> ''
	ORDER BY tasks.workspace_id, lower(left(btrim(label.name), 60)), tasks.created_at, tasks.id, label.position
)
INSERT INTO "labels" ("id", "workspace_id", "name", "color")
SELECT gen_random_uuid()::text, workspace_id, name,
	(ARRAY['#5e6ad2', '#26b5ce', '#4cb782', '#f2c94c', '#f2994a', '#eb5757', '#bb87fc', '#95a2b3'])[1 + mod(abs(hashtext(lower(name))::bigint), 8)]
FROM named;--> statement-breakpoint
INSERT INTO "task_labels" ("task_id", "label_id")
SELECT DISTINCT tasks.id, labels.id
FROM tasks
CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(tasks.labels_json) = 'array' THEN tasks.labels_json ELSE '[]' END) AS label(name)
JOIN labels ON labels.workspace_id = tasks.workspace_id AND lower(labels.name) = lower(left(btrim(label.name), 60));--> statement-breakpoint
ALTER TABLE "tasks" DROP COLUMN "labels_json";
