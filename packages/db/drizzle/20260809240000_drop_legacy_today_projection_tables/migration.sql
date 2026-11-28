DO $$
BEGIN
  IF to_regclass('public.operations_inbox') IS NOT NULL THEN
    IF to_regclass('public.operations_today_projection') IS NULL
      OR EXISTS (
        SELECT id FROM "operations_inbox"
        EXCEPT
        SELECT id FROM "operations_today_projection"
      ) THEN
      RAISE EXCEPTION 'Cannot remove operations_inbox: canonical copy is incomplete';
    END IF;
    DROP TABLE "operations_inbox";
  END IF;

  IF to_regclass('public.inbox_occurrences') IS NOT NULL THEN
    IF to_regclass('public.today_projection_occurrences') IS NULL
      OR EXISTS (
        SELECT id FROM "inbox_occurrences"
        EXCEPT
        SELECT id FROM "today_projection_occurrences"
      ) THEN
      RAISE EXCEPTION 'Cannot remove inbox_occurrences: canonical copy is incomplete';
    END IF;
    DROP TABLE "inbox_occurrences";
  END IF;

  IF to_regclass('public.inbox_projection_snapshots') IS NOT NULL THEN
    IF to_regclass('public.today_projection_snapshots') IS NULL
      OR EXISTS (
        SELECT scope_key FROM "inbox_projection_snapshots"
        EXCEPT
        SELECT scope_key FROM "today_projection_snapshots"
      ) THEN
      RAISE EXCEPTION 'Cannot remove inbox_projection_snapshots: canonical copy is incomplete';
    END IF;
    DROP TABLE "inbox_projection_snapshots";
  END IF;

  IF to_regclass('public.inbox_action_results') IS NOT NULL THEN
    IF to_regclass('public.today_projection_action_results') IS NULL
      OR EXISTS (
        SELECT id FROM "inbox_action_results"
        EXCEPT
        SELECT id FROM "today_projection_action_results"
      ) THEN
      RAISE EXCEPTION 'Cannot remove inbox_action_results: canonical copy is incomplete';
    END IF;
    DROP TABLE "inbox_action_results";
  END IF;
END $$;
