DO $$
BEGIN
  IF to_regclass('public.operations_inbox') IS NOT NULL
    AND to_regclass('public.operations_today_projection') IS NOT NULL THEN
    INSERT INTO "operations_today_projection" (
      "id", "workspace_id", "project_id", "dedupe_key", "category", "severity",
      "reason_code", "state", "condition_at", "detected_at", "safe_summary",
      "traceparent", "metadata_json", "created_at", "updated_at"
    )
    SELECT
      "id", "workspace_id", "project_id", "dedupe_key", "category", "severity",
      "reason_code", "state", "condition_at", "detected_at", "safe_summary",
      "traceparent", "metadata_json", "created_at", "updated_at"
    FROM "operations_inbox"
    ON CONFLICT ("id") DO NOTHING;
  END IF;

  IF to_regclass('public.inbox_occurrences') IS NOT NULL
    AND to_regclass('public.today_projection_occurrences') IS NOT NULL THEN
    INSERT INTO "today_projection_occurrences" (
      "id", "workspace_id", "project_id", "recipient_actor_type",
      "recipient_actor_id", "source_adapter", "dedupe_key", "state", "group",
      "rank_score", "condition_at", "updated_at", "occurrence_json", "created_at"
    )
    SELECT
      "id", "workspace_id", "project_id", "recipient_actor_type",
      "recipient_actor_id", "source_adapter", "dedupe_key", "state", "group",
      "rank_score", "condition_at", "updated_at", "occurrence_json", "created_at"
    FROM "inbox_occurrences"
    ON CONFLICT ("id") DO NOTHING;
  END IF;

  IF to_regclass('public.inbox_projection_snapshots') IS NOT NULL
    AND to_regclass('public.today_projection_snapshots') IS NOT NULL THEN
    INSERT INTO "today_projection_snapshots" (
      "scope_key", "workspace_id", "project_id", "snapshot_id", "watermark",
      "state", "sources_json", "captured_at"
    )
    SELECT
      "scope_key", "workspace_id", "project_id", "snapshot_id", "watermark",
      "state", "sources_json", "captured_at"
    FROM "inbox_projection_snapshots"
    ON CONFLICT ("scope_key") DO NOTHING;
  END IF;

  IF to_regclass('public.inbox_action_results') IS NOT NULL
    AND to_regclass('public.today_projection_action_results') IS NOT NULL THEN
    INSERT INTO "today_projection_action_results" (
      "id", "workspace_id", "item_id", "idempotency_key", "payload_digest",
      "command_id", "state", "occurrence_json", "rejection_json", "created_at"
    )
    SELECT
      "id", "workspace_id", "item_id", "idempotency_key", "payload_digest",
      "command_id", "state", "occurrence_json", "rejection_json", "created_at"
    FROM "inbox_action_results"
    ON CONFLICT ("id") DO NOTHING;
  END IF;
END $$;
