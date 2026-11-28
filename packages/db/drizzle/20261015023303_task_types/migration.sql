CREATE TABLE "task_types" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"outcome" text,
	"default_loop" text,
	"position" integer NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_types_name_check" CHECK (char_length("name") BETWEEN 1 AND 60),
	CONSTRAINT "task_types_outcome_check" CHECK ("outcome" IN ('feature', 'bug', 'refactor', 'investigation', 'docs', 'migration'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "task_types_workspace_name_uidx" ON "task_types" ("workspace_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "task_types_workspace_default_uidx" ON "task_types" ("workspace_id") WHERE "is_default";--> statement-breakpoint
ALTER TABLE "task_types" ADD CONSTRAINT "task_types_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE FUNCTION "kitman_seed_task_types"(workspace text) RETURNS void LANGUAGE sql AS $$
	INSERT INTO "task_types" ("id", "workspace_id", "name", "color", "outcome", "default_loop", "position", "is_default")
	SELECT gen_random_uuid()::text, workspace, seeded.name, seeded.color, seeded.outcome, seeded.loop, seeded.position, seeded.position = 0
	FROM (VALUES
		('Feature', '#5e6ad2', 'feature', 'build', 0),
		('Bug', '#eb5757', 'bug', 'build', 1),
		('Refactor', '#bb87fc', 'refactor', 'build', 2),
		('Docs', '#26b5ce', 'docs', 'build', 3),
		('Migration', '#f2994a', 'migration', 'build', 4),
		('Investigation', '#4cb782', 'investigation', 'research', 5)
	) AS seeded(name, color, outcome, loop, position)
$$;--> statement-breakpoint
CREATE FUNCTION "kitman_seed_workspace_task_types"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM "kitman_seed_task_types"(NEW.id);
	RETURN NULL;
END
$$;--> statement-breakpoint
CREATE TRIGGER "organizations_seed_task_types" AFTER INSERT ON "organizations"
	FOR EACH ROW EXECUTE FUNCTION "kitman_seed_workspace_task_types"();--> statement-breakpoint
SELECT "kitman_seed_task_types"(id) FROM "organizations";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "type_id" text;--> statement-breakpoint
UPDATE "tasks" SET "type_id" = "task_types"."id"
FROM "task_types"
WHERE "task_types"."workspace_id" = "tasks"."workspace_id" AND "task_types"."is_default";--> statement-breakpoint
ALTER TABLE "tasks" ALTER COLUMN "type_id" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_type_idx" ON "tasks" ("type_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_type_id_task_types_id_fkey" FOREIGN KEY ("type_id") REFERENCES "task_types"("id");
