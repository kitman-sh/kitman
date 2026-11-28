DROP TABLE IF EXISTS "trello_card_links";
--> statement-breakpoint
DROP TABLE IF EXISTS "sync_runs";
--> statement-breakpoint
DROP TABLE IF EXISTS "trello_boards";
--> statement-breakpoint
UPDATE "projects" SET "source_type" = 'manual' WHERE "source_type" = 'trello';
--> statement-breakpoint
UPDATE "tasks"
SET
  "source_type" = 'external',
  "source_external_id" = CASE
    WHEN "source_external_id" IS NULL THEN NULL
    ELSE 'legacy:' || "id" || ':' || "source_external_id"
  END
WHERE "source_type" = 'trello';
--> statement-breakpoint
DELETE FROM "integrations" WHERE "provider" = 'trello';
