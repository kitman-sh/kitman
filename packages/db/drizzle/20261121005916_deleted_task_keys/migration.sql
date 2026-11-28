CREATE TABLE "deleted_task_keys" (
	"workspace_id" text,
	"key" text,
	"task_id" text,
	"team_id" text NOT NULL,
	"deleted_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deleted_task_keys_pkey" PRIMARY KEY("workspace_id","key","task_id")
);
--> statement-breakpoint
CREATE INDEX "deleted_task_keys_task_idx" ON "deleted_task_keys" ("task_id");--> statement-breakpoint
CREATE INDEX "deleted_task_keys_team_idx" ON "deleted_task_keys" ("team_id");--> statement-breakpoint
ALTER TABLE "deleted_task_keys" ADD CONSTRAINT "deleted_task_keys_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
-- A Task deleted while its Team remains leaves its keys; one deleted with its Team, in the Team's trigger below.
CREATE FUNCTION kitman_keep_deleted_task_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO deleted_task_keys (workspace_id, key, task_id, team_id)
  SELECT task_keys.workspace_id, task_keys.key, task_keys.task_id, OLD.team_id
  FROM task_keys
  WHERE task_keys.task_id = OLD.id
    AND EXISTS (SELECT 1 FROM teams WHERE teams.id = OLD.team_id)
  ON CONFLICT DO NOTHING;
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER tasks_keep_deleted_keys BEFORE DELETE ON public.tasks FOR EACH ROW EXECUTE FUNCTION kitman_keep_deleted_task_keys();--> statement-breakpoint
-- A deleted Team no longer says who may read it, so only a Workspace-visible Team's Tasks stay known as deleted.
CREATE FUNCTION kitman_keep_deleted_team_task_keys() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.visibility = 'private' THEN
    DELETE FROM deleted_task_keys WHERE team_id = OLD.id;
  ELSIF EXISTS (SELECT 1 FROM organizations WHERE organizations.id = OLD.organization_id) THEN
    INSERT INTO deleted_task_keys (workspace_id, key, task_id, team_id)
    SELECT task_keys.workspace_id, task_keys.key, task_keys.task_id, OLD.id
    FROM task_keys
    JOIN tasks ON tasks.id = task_keys.task_id
    WHERE tasks.team_id = OLD.id
    ON CONFLICT DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER teams_keep_deleted_task_keys BEFORE DELETE ON public.teams FOR EACH ROW EXECUTE FUNCTION kitman_keep_deleted_team_task_keys();--> statement-breakpoint
-- A number a Team gave out that no Task holds was deleted earlier, under some of the Team's keys; all are kept.
INSERT INTO deleted_task_keys (workspace_id, key, task_id, team_id)
SELECT task_teams.workspace_id, team_keys.key || '-' || issued.number, 'deleted-' || task_teams.team_id || '-' || issued.number, task_teams.team_id
FROM task_teams
CROSS JOIN LATERAL generate_series(1, task_teams.next_task_number - 1) AS issued(number)
JOIN team_keys ON team_keys.team_id = task_teams.team_id AND team_keys.status IN ('current', 'previous')
WHERE NOT EXISTS (
  SELECT 1
  FROM task_keys
  JOIN team_keys AS held ON held.team_id = task_teams.team_id AND held.status IN ('current', 'previous')
  WHERE task_keys.workspace_id = task_teams.workspace_id AND task_keys.key = held.key || '-' || issued.number
)
ON CONFLICT DO NOTHING;
