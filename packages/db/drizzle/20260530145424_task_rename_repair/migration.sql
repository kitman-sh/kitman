DO $$
DECLARE
  pair text[];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['work_items', 'tasks'],
    ARRAY['work_item_thread_entries', 'task_thread_entries'],
    ARRAY['work_item_links', 'task_links'],
    ARRAY['work_item_assets', 'task_assets']
  ] LOOP
    IF to_regclass(format('public.%I', pair[1])) IS NOT NULL
      AND to_regclass(format('public.%I', pair[2])) IS NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', pair[1], pair[2]);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  item text[];
BEGIN
  FOREACH item SLICE 1 IN ARRAY ARRAY[
    ARRAY['trello_card_links', 'work_item_id', 'task_id'],
    ARRAY['context_packs', 'work_item_id', 'task_id'],
    ARRAY['work_sessions', 'work_item_id', 'task_id'],
    ARRAY['work_session_updates', 'work_item_id', 'task_id'],
    ARRAY['task_thread_entries', 'work_item_id', 'task_id'],
    ARRAY['task_links', 'work_item_id', 'task_id'],
    ARRAY['task_assets', 'work_item_id', 'task_id'],
    ARRAY['agent_runs', 'work_item_id', 'task_id'],
    ARRAY['agent_run_commands', 'work_item_id', 'task_id'],
    ARRAY['live_events', 'work_item_id', 'task_id']
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = item[1] AND column_name = item[2]
    ) AND NOT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = item[1] AND column_name = item[3]
    ) THEN
      EXECUTE format('ALTER TABLE %I RENAME COLUMN %I TO %I', item[1], item[2], item[3]);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "live_events_source_id_uidx";
--> statement-breakpoint
DO $$
DECLARE
  pair text[];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ARRAY['agent_run_commands_work_item_status_idx', 'agent_run_commands_task_status_idx'],
    ARRAY['agent_runs_work_item_status_idx', 'agent_runs_task_status_idx'],
    ARRAY['context_packs_work_item_mode_created_idx', 'context_packs_task_mode_created_idx'],
    ARRAY['live_events_work_item_created_idx', 'live_events_task_created_idx'],
    ARRAY['trello_card_links_work_item_id_idx', 'trello_card_links_task_id_idx'],
    ARRAY['work_item_assets_work_item_status_created_idx', 'task_assets_task_status_created_idx'],
    ARRAY['work_item_assets_session_id_idx', 'task_assets_session_id_idx'],
    ARRAY['work_item_assets_workspace_status_idx', 'task_assets_workspace_status_idx'],
    ARRAY['work_item_assets_bucket_object_key_uidx', 'task_assets_bucket_object_key_uidx'],
    ARRAY['work_item_links_work_item_id_idx', 'task_links_task_id_idx'],
    ARRAY['work_item_links_provider_external_idx', 'task_links_provider_external_idx'],
    ARRAY['work_item_thread_entries_work_item_created_idx', 'task_thread_entries_task_created_idx'],
    ARRAY['work_item_thread_entries_session_id_idx', 'task_thread_entries_session_id_idx'],
    ARRAY['work_item_thread_entries_kind_idx', 'task_thread_entries_kind_idx'],
    ARRAY['work_item_thread_entries_reply_to_entry_id_idx', 'task_thread_entries_reply_to_entry_id_idx'],
    ARRAY['work_items_workspace_id_idx', 'tasks_workspace_id_idx'],
    ARRAY['work_items_project_id_idx', 'tasks_project_id_idx'],
    ARRAY['work_items_status_idx', 'tasks_status_idx'],
    ARRAY['work_items_assigned_agent_identity_id_idx', 'tasks_assigned_agent_identity_id_idx'],
    ARRAY['work_items_source_idx', 'tasks_source_idx'],
    ARRAY['work_items_id_project_id_uidx', 'tasks_id_project_id_uidx'],
    ARRAY['work_items_source_uidx', 'tasks_source_uidx'],
    ARRAY['work_session_updates_work_item_id_idx', 'work_session_updates_task_id_idx'],
    ARRAY['work_sessions_work_item_id_idx', 'work_sessions_task_id_idx'],
    ARRAY['work_sessions_id_work_item_id_uidx', 'work_sessions_id_task_id_uidx']
  ] LOOP
    IF to_regclass(format('public.%I', pair[1])) IS NOT NULL
      AND to_regclass(format('public.%I', pair[2])) IS NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', pair[1], pair[2]);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  item text[];
BEGIN
  FOREACH item SLICE 1 IN ARRAY ARRAY[
    ARRAY['agent_run_commands', 'agent_run_commands_work_item_id_work_items_id_fkey', 'agent_run_commands_task_id_tasks_id_fkey'],
    ARRAY['agent_run_commands', 'agent_run_commands_work_item_project_fkey', 'agent_run_commands_task_project_fkey'],
    ARRAY['agent_runs', 'agent_runs_work_item_id_work_items_id_fkey', 'agent_runs_task_id_tasks_id_fkey'],
    ARRAY['agent_runs', 'agent_runs_work_item_project_fkey', 'agent_runs_task_project_fkey'],
    ARRAY['context_packs', 'context_packs_work_item_id_work_items_id_fkey', 'context_packs_task_id_tasks_id_fkey'],
    ARRAY['context_packs', 'context_packs_work_item_project_fkey', 'context_packs_task_project_fkey'],
    ARRAY['trello_card_links', 'trello_card_links_work_item_id_work_items_id_fkey', 'trello_card_links_task_id_tasks_id_fkey'],
    ARRAY['task_assets', 'work_item_assets_project_id_projects_id_fkey', 'task_assets_project_id_projects_id_fkey'],
    ARRAY['task_assets', 'work_item_assets_work_item_id_work_items_id_fkey', 'task_assets_task_id_tasks_id_fkey'],
    ARRAY['task_assets', 'work_item_assets_session_id_work_sessions_id_fkey', 'task_assets_session_id_work_sessions_id_fkey'],
    ARRAY['task_assets', 'work_item_assets_work_item_project_fkey', 'task_assets_task_project_fkey'],
    ARRAY['task_links', 'work_item_links_project_id_projects_id_fkey', 'task_links_project_id_projects_id_fkey'],
    ARRAY['task_links', 'work_item_links_work_item_id_work_items_id_fkey', 'task_links_task_id_tasks_id_fkey'],
    ARRAY['task_links', 'work_item_links_work_item_project_fkey', 'task_links_task_project_fkey'],
    ARRAY['task_thread_entries', 'work_item_thread_entries_project_id_projects_id_fkey', 'task_thread_entries_project_id_projects_id_fkey'],
    ARRAY['task_thread_entries', 'work_item_thread_entries_work_item_id_work_items_id_fkey', 'task_thread_entries_task_id_tasks_id_fkey'],
    ARRAY['task_thread_entries', 'work_item_thread_entries_session_id_work_sessions_id_fkey', 'task_thread_entries_session_id_work_sessions_id_fkey'],
    ARRAY['task_thread_entries', 'work_item_thread_entries_work_item_project_fkey', 'task_thread_entries_task_project_fkey'],
    ARRAY['tasks', 'work_items_project_id_projects_id_fkey', 'tasks_project_id_projects_id_fkey'],
    ARRAY['work_session_updates', 'work_session_updates_work_item_id_work_items_id_fkey', 'work_session_updates_task_id_tasks_id_fkey'],
    ARRAY['work_session_updates', 'work_session_updates_session_work_item_fkey', 'work_session_updates_session_task_fkey'],
    ARRAY['work_sessions', 'work_sessions_work_item_id_work_items_id_fkey', 'work_sessions_task_id_tasks_id_fkey'],
    ARRAY['work_sessions', 'work_sessions_work_item_project_fkey', 'work_sessions_task_project_fkey']
  ] LOOP
    IF to_regclass(format('public.%I', item[1])) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass(format('public.%I', item[1])) AND conname = item[2]
      ) AND NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = to_regclass(format('public.%I', item[1])) AND conname = item[3]
      ) THEN
      EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', item[1], item[2], item[3]);
    END IF;
  END LOOP;
END $$;
