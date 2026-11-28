DO $$
BEGIN
  IF to_regclass('public.operations_inbox') IS NOT NULL
    AND to_regclass('public.operations_today_projection') IS NULL THEN
    ALTER TABLE "operations_inbox" RENAME TO "operations_today_projection";
  END IF;
  IF to_regclass('public.inbox_occurrences') IS NOT NULL
    AND to_regclass('public.today_projection_occurrences') IS NULL THEN
    ALTER TABLE "inbox_occurrences" RENAME TO "today_projection_occurrences";
  END IF;
  IF to_regclass('public.inbox_projection_snapshots') IS NOT NULL
    AND to_regclass('public.today_projection_snapshots') IS NULL THEN
    ALTER TABLE "inbox_projection_snapshots" RENAME TO "today_projection_snapshots";
  END IF;
  IF to_regclass('public.inbox_action_results') IS NOT NULL
    AND to_regclass('public.today_projection_action_results') IS NULL THEN
    ALTER TABLE "inbox_action_results" RENAME TO "today_projection_action_results";
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  legacy_prefix text;
  canonical_prefix text;
  constraint_record record;
  index_record record;
BEGIN
  FOR legacy_prefix, canonical_prefix IN
    VALUES
      ('operations_inbox', 'operations_today_projection'),
      ('inbox_occurrences', 'today_projection_occurrences'),
      ('inbox_projection_snapshots', 'today_projection_snapshots'),
      ('inbox_action_results', 'today_projection_action_results')
  LOOP
    FOR constraint_record IN
      SELECT conrelid::regclass AS relation_name, conname
      FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace
        AND conname LIKE legacy_prefix || '%'
    LOOP
      EXECUTE format(
        'ALTER TABLE %s RENAME CONSTRAINT %I TO %I',
        constraint_record.relation_name,
        constraint_record.conname,
        replace(constraint_record.conname, legacy_prefix, canonical_prefix)
      );
    END LOOP;

    FOR index_record IN
      SELECT index_class.relname
      FROM pg_class index_class
      JOIN pg_namespace index_namespace ON index_namespace.oid = index_class.relnamespace
      WHERE index_namespace.nspname = 'public'
        AND index_class.relkind = 'i'
        AND index_class.relname LIKE legacy_prefix || '%'
    LOOP
      EXECUTE format(
        'ALTER INDEX public.%I RENAME TO %I',
        index_record.relname,
        replace(index_record.relname, legacy_prefix, canonical_prefix)
      );
    END LOOP;
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE "today_projection_occurrences"
  ADD COLUMN IF NOT EXISTS "recipient_actor_type" text,
  ADD COLUMN IF NOT EXISTS "recipient_actor_id" text;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'today_projection_occurrences_recipient_pair_check'
      AND conrelid = 'today_projection_occurrences'::regclass
  ) THEN
    ALTER TABLE "today_projection_occurrences"
      ADD CONSTRAINT "today_projection_occurrences_recipient_pair_check"
      CHECK (("recipient_actor_type" IS NULL) = ("recipient_actor_id" IS NULL));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "today_projection_occurrences_recipient_idx"
  ON "today_projection_occurrences" ("workspace_id", "recipient_actor_type", "recipient_actor_id", "state", "group");
CREATE INDEX IF NOT EXISTS "today_projection_occurrences_open_counts_idx"
  ON "today_projection_occurrences" ("workspace_id", "project_id", "group") WHERE "state" = 'open';
