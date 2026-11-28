CREATE TABLE "project_delivery_settings" (
	"project_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"default_repo_binding_id" text,
	"standard_branch_template" text DEFAULT 'feature/{taskKey}' NOT NULL,
	"epic_branch_template" text DEFAULT 'feature/{epicTaskKey}' NOT NULL,
	"isolated_child_branch_template" text DEFAULT 'feature/{epicTaskKey}/{taskKey}' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_task_key_counters" (
	"workspace_id" text PRIMARY KEY,
	"prefix" text NOT NULL,
	"next_number" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_task_key_counters_prefix_check" CHECK ("prefix" ~ '^[A-Z][A-Z0-9]{1,11}$'),
	CONSTRAINT "workspace_task_key_counters_next_number_check" CHECK ("next_number" > 0),
	CONSTRAINT "workspace_task_key_counters_revision_check" CHECK ("revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "task_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
WITH "ranked" AS (
	SELECT "id", 'KIT-' || row_number() OVER (PARTITION BY "workspace_id" ORDER BY "created_at", "id") AS "task_key"
	FROM "tasks"
)
UPDATE "tasks" SET "task_key" = "ranked"."task_key" FROM "ranked" WHERE "tasks"."id" = "ranked"."id";--> statement-breakpoint
INSERT INTO "workspace_task_key_counters" ("workspace_id", "prefix", "next_number", "revision", "created_at", "updated_at")
SELECT "workspace_id", 'KIT', count(*) + 1, 1, now(), now() FROM "tasks" GROUP BY "workspace_id"
ON CONFLICT ("workspace_id") DO NOTHING;--> statement-breakpoint
CREATE FUNCTION "allocate_task_key"() RETURNS trigger AS $$
DECLARE
	"allocated_prefix" text;
	"allocated_number" integer;
	"workspace_slug" text;
BEGIN
	SELECT "slug" INTO "workspace_slug" FROM "organizations" WHERE "id" = NEW."workspace_id";
	INSERT INTO "workspace_task_key_counters" ("workspace_id", "prefix", "next_number", "revision", "created_at", "updated_at")
	VALUES (
		NEW."workspace_id",
		CASE
			WHEN regexp_replace(upper("workspace_slug"), '[^A-Z0-9]', '', 'g') ~ '^[A-Z]'
			THEN left(regexp_replace(upper("workspace_slug"), '[^A-Z0-9]', '', 'g'), 6)
			ELSE left('K' || regexp_replace(upper("workspace_slug"), '[^A-Z0-9]', '', 'g'), 6)
		END,
		1,
		1,
		now(),
		now()
	)
	ON CONFLICT ("workspace_id") DO NOTHING;
	UPDATE "workspace_task_key_counters"
	SET "next_number" = "next_number" + 1, "updated_at" = now()
	WHERE "workspace_id" = NEW."workspace_id"
	RETURNING "prefix", "next_number" - 1 INTO "allocated_prefix", "allocated_number";
	NEW."task_key" := "allocated_prefix" || '-' || "allocated_number";
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tasks_allocate_task_key_trigger" BEFORE INSERT ON "tasks"
FOR EACH ROW EXECUTE FUNCTION "allocate_task_key"();--> statement-breakpoint
CREATE FUNCTION "prevent_task_key_change"() RETURNS trigger AS $$
BEGIN
	IF NEW."task_key" IS DISTINCT FROM OLD."task_key" THEN
		RAISE EXCEPTION 'TaskKey is immutable';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "tasks_task_key_immutable_trigger" BEFORE UPDATE OF "task_key" ON "tasks"
FOR EACH ROW EXECUTE FUNCTION "prevent_task_key_change"();--> statement-breakpoint
CREATE INDEX "project_delivery_settings_workspace_idx" ON "project_delivery_settings" ("workspace_id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_workspace_task_key_uidx" ON "tasks" ("workspace_id","task_key");--> statement-breakpoint
ALTER TABLE "project_delivery_settings" ADD CONSTRAINT "project_delivery_settings_project_workspace_fkey" FOREIGN KEY ("project_id","workspace_id") REFERENCES "projects"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_delivery_settings" ADD CONSTRAINT "project_delivery_settings_default_binding_project_fkey" FOREIGN KEY ("default_repo_binding_id","project_id") REFERENCES "repo_bindings"("id","project_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_task_key_check" CHECK ("task_key" ~ '^[A-Z][A-Z0-9]{1,11}-[1-9][0-9]*$');
