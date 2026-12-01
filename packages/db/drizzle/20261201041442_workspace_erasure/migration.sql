-- Deleting a Workspace erases its append-only records too; only the erasure's own transaction names it.
CREATE OR REPLACE FUNCTION kitman_erasing_workspace(workspace_id text) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT current_setting('kitman.erasing_workspace', true) = workspace_id
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kitman_reject_immutable_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND kitman_erasing_workspace(OLD."workspace_id") THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'immutable operational run record cannot be changed' USING ERRCODE = '55006';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kitman_reject_delivery_record_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND kitman_erasing_workspace(OLD."workspace_id") THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'immutable delivery records cannot be updated or deleted';
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION kitman_reject_epic_delivery_fact_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND kitman_erasing_workspace(OLD."workspace_id") THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION 'Epic delivery coordination facts are append-only';
END;
$$;
