DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM tasks task
    LEFT JOIN projects project
      ON project.id = task.project_id
     AND project.workspace_id = task.workspace_id
    WHERE project.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Task workspace does not match Project workspace';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM task_views task_view
    LEFT JOIN projects project
      ON project.id = task_view.scope_id
     AND project.workspace_id = task_view.workspace_id
    WHERE task_view.scope_type = 'project'
      AND project.id IS NULL
  ) THEN
    RAISE EXCEPTION 'Project-scoped TaskView workspace does not match Project workspace';
  END IF;
END
$$;

ALTER TABLE "tasks"
  DROP CONSTRAINT IF EXISTS "tasks_project_id_projects_id_fk";

ALTER TABLE "tasks"
  ADD CONSTRAINT "tasks_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id")
  REFERENCES "projects" ("id", "workspace_id")
  ON DELETE CASCADE;

CREATE OR REPLACE FUNCTION enforce_task_view_project_workspace()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.scope_type = 'project' AND NOT EXISTS (
    SELECT 1
    FROM projects project
    WHERE project.id = NEW.scope_id
      AND project.workspace_id = NEW.workspace_id
  ) THEN
    RAISE EXCEPTION 'Project-scoped TaskView workspace does not match Project workspace'
      USING ERRCODE = '23503', CONSTRAINT = 'task_views_project_workspace_fkey';
  END IF;
  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS task_views_project_workspace_trigger ON task_views;
CREATE TRIGGER task_views_project_workspace_trigger
BEFORE INSERT OR UPDATE OF scope_type, scope_id, workspace_id ON task_views
FOR EACH ROW
EXECUTE FUNCTION enforce_task_view_project_workspace();
