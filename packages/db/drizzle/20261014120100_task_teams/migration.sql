CREATE TABLE "task_teams" (
	"team_id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"description" text,
	"default_state_id" text NOT NULL,
	"triage_enabled" boolean DEFAULT true NOT NULL,
	"triage_member_ids" jsonb DEFAULT '[]' NOT NULL,
	"triage_index" integer DEFAULT 0 NOT NULL,
	"milestone_mapping" jsonb DEFAULT '{}' NOT NULL,
	"next_task_number" integer DEFAULT 1 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "team_keys" (
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"team_id" text,
	"status" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_keys_status_check" CHECK ("status" IN ('current', 'previous', 'reserved')),
	CONSTRAINT "team_keys_team_check" CHECK (("status" = 'reserved') = ("team_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "workflow_states" (
	"id" text PRIMARY KEY,
	"team_id" text NOT NULL,
	"name" text NOT NULL,
	"category" text NOT NULL,
	"position" integer NOT NULL,
	"color" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_states_category_check" CHECK ("category" IN ('triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'))
);
--> statement-breakpoint
CREATE INDEX "task_teams_workspace_idx" ON "task_teams" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "team_keys_workspace_key_uidx" ON "team_keys" ("workspace_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX "team_keys_team_current_uidx" ON "team_keys" ("team_id") WHERE "status" = 'current';--> statement-breakpoint
CREATE INDEX "workflow_states_team_idx" ON "workflow_states" ("team_id","position");--> statement-breakpoint
ALTER TABLE "task_teams" ADD CONSTRAINT "task_teams_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_teams" ADD CONSTRAINT "task_teams_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "team_keys" ADD CONSTRAINT "team_keys_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "team_keys" ADD CONSTRAINT "team_keys_team_id_task_teams_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "task_teams"("team_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflow_states" ADD CONSTRAINT "workflow_states_team_id_task_teams_team_id_fkey" FOREIGN KEY ("team_id") REFERENCES "task_teams"("team_id") ON DELETE CASCADE;--> statement-breakpoint
INSERT INTO "team_keys" ("workspace_id", "key", "status")
SELECT DISTINCT "workspace_id", upper(substring("key" FROM '^([A-Za-z][A-Za-z0-9]*)-[0-9]+$')), 'reserved'
FROM (
  SELECT "workspace_id", "task_key" AS "key" FROM "tasks"
  UNION ALL
  SELECT "workspace_id", "work_source_key" FROM "tasks" WHERE "work_source_key" IS NOT NULL
) AS "old_keys"
WHERE "key" ~ '^[A-Za-z][A-Za-z0-9]*-[0-9]+$'
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "teams" ("id", "name", "organization_id", "created_at", "updated_at")
SELECT gen_random_uuid()::text, "organizations"."name", "organizations"."id", now(), now()
FROM "organizations"
WHERE NOT EXISTS (SELECT 1 FROM "teams" WHERE "teams"."organization_id" = "organizations"."id");--> statement-breakpoint
CREATE FUNCTION "kitman_derive_team_key"("team_name" text, "workspace" text) RETURNS text AS $$
DECLARE
  "words" text[] := array_remove(regexp_split_to_array(upper("team_name"), '[^A-Z0-9]+'), '');
  "base" text;
  "candidate" text;
  "suffix" integer := 2;
BEGIN
  IF coalesce(array_length("words", 1), 0) >= 2 THEN
    "base" := (SELECT string_agg(left("word", 1), '' ORDER BY "position") FROM unnest("words") WITH ORDINALITY AS "w"("word", "position"));
  ELSE
    "base" := left(coalesce("words"[1], ''), 3);
  END IF;
  "base" := left(regexp_replace("base", '^[0-9]+', ''), 7);
  IF length("base") < 2 THEN
    "base" := left(regexp_replace(array_to_string("words", ''), '^[0-9]+', '') || 'TEAM', 3);
  END IF;
  "candidate" := "base";
  WHILE EXISTS (SELECT 1 FROM "team_keys" WHERE "workspace_id" = "workspace" AND "key" = "candidate") LOOP
    "candidate" := left("base", 7 - length("suffix"::text)) || "suffix"::text;
    "suffix" := "suffix" + 1;
  END LOOP;
  RETURN "candidate";
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DO $$
DECLARE
  "team" record;
  "key" text;
  "state_ids" text[];
BEGIN
  FOR "team" IN SELECT "id", "name", "organization_id" FROM "teams" ORDER BY "created_at", "id" LOOP
    "key" := "kitman_derive_team_key"("team"."name", "team"."organization_id");
    "state_ids" := ARRAY(SELECT gen_random_uuid()::text FROM generate_series(1, 8));
    INSERT INTO "task_teams" ("team_id", "workspace_id", "key", "default_state_id", "triage_enabled", "milestone_mapping")
    VALUES (
      "team"."id",
      "team"."organization_id",
      "key",
      "state_ids"[2],
      true,
      jsonb_build_object('started', "state_ids"[4], 'change_request_opened', "state_ids"[5], 'merged', "state_ids"[6])
    );
    INSERT INTO "team_keys" ("workspace_id", "key", "team_id", "status")
    VALUES ("team"."organization_id", "key", "team"."id", 'current');
    INSERT INTO "workflow_states" ("id", "team_id", "name", "category", "position", "color")
    VALUES
      ("state_ids"[1], "team"."id", 'Triage', 'triage', 0, '#8b5cf6'),
      ("state_ids"[2], "team"."id", 'Backlog', 'backlog', 1, '#94a3b8'),
      ("state_ids"[3], "team"."id", 'Todo', 'unstarted', 2, '#64748b'),
      ("state_ids"[4], "team"."id", 'In Progress', 'started', 3, '#f59e0b'),
      ("state_ids"[5], "team"."id", 'In Review', 'started', 4, '#22c55e'),
      ("state_ids"[6], "team"."id", 'Done', 'completed', 5, '#6366f1'),
      ("state_ids"[7], "team"."id", 'Canceled', 'canceled', 6, '#9ca3af'),
      ("state_ids"[8], "team"."id", 'Duplicate', 'duplicate', 7, '#9ca3af');
  END LOOP;
END;
$$;--> statement-breakpoint
DROP FUNCTION "kitman_derive_team_key"(text, text);
