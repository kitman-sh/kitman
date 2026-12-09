CREATE TABLE "event_sequences" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"last" bigint NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER "event_sequences_workspace_fence" BEFORE INSERT ON "event_sequences" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "sequence" bigint;
--> statement-breakpoint
-- Events recorded before sequences number in the order they were received, past the append-only guard as in
-- 20261207104805_mission_rename.
ALTER TABLE "events" DISABLE TRIGGER trigger_occurrences_immutable_trg;
--> statement-breakpoint
UPDATE "events" SET "sequence" = numbered."sequence"
FROM (
	SELECT "id", row_number() OVER (PARTITION BY "workspace_id" ORDER BY "received_at", "created_at", "id") AS "sequence"
	FROM "events"
) AS numbered
WHERE "events"."id" = numbered."id";
--> statement-breakpoint
ALTER TABLE "events" ENABLE TRIGGER trigger_occurrences_immutable_trg;
--> statement-breakpoint
INSERT INTO "event_sequences" ("workspace_id", "last")
SELECT "workspace_id", max("sequence") FROM "events" GROUP BY "workspace_id";
--> statement-breakpoint
ALTER TABLE "events" ALTER COLUMN "sequence" SET NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "events_workspace_sequence_uidx" ON "events" ("workspace_id","sequence");
