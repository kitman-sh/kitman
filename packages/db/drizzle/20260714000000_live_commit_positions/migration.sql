CREATE SEQUENCE IF NOT EXISTS "live_events_commit_position_seq" AS bigint;

ALTER TABLE "live_events"
  ADD COLUMN IF NOT EXISTS "commit_position" bigint,
  ADD COLUMN IF NOT EXISTS "committed_at" timestamp;

UPDATE "live_events"
SET "committed_at" = "created_at"
WHERE "committed_at" IS NULL;

-- Historical rows do not have a recoverable commit order. Keep them behind an
-- explicit zero cursor, using a stable negative boundary only for migration
-- bookkeeping; the HTTP snapshot is authoritative for those rows.
WITH ordered_events AS (
  SELECT
    "id",
    (-COUNT(*) OVER () - 1 + row_number() OVER (ORDER BY "created_at", "id"))::bigint AS "commit_position"
  FROM "live_events"
  WHERE "commit_position" IS NULL
)
UPDATE "live_events" AS events
SET "commit_position" = ordered_events."commit_position"
FROM ordered_events
WHERE events."id" = ordered_events."id";

-- New events must start at +1. Negative backfill positions are intentionally
-- excluded from the sequence and from cursor replay after the zero boundary.
SELECT setval(
  'live_events_commit_position_seq',
  COALESCE((SELECT MAX("commit_position") FROM "live_events" WHERE "commit_position" > 0), 1),
  (SELECT EXISTS (SELECT 1 FROM "live_events" WHERE "commit_position" > 0))
);

ALTER TABLE "live_events"
  ALTER COLUMN "commit_position" SET DEFAULT nextval('live_events_commit_position_seq'),
  ALTER COLUMN "commit_position" SET NOT NULL,
  ALTER COLUMN "committed_at" SET DEFAULT clock_timestamp(),
  ALTER COLUMN "committed_at" SET NOT NULL;

ALTER SEQUENCE "live_events_commit_position_seq" OWNED BY "live_events"."commit_position";

CREATE UNIQUE INDEX IF NOT EXISTS "live_events_commit_position_uidx"
  ON "live_events" ("commit_position");
