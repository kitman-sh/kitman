ALTER TABLE "run_event_waits" ADD COLUMN "kind" text DEFAULT 'event' NOT NULL;--> statement-breakpoint
-- An open `nextEvents` read: only it registers under a `next_events/` deferred name, whatever Event a `waitFor` names.
UPDATE "run_event_waits" SET "kind" = 'next_events' WHERE "deferred_name" LIKE 'next\_events/%';--> statement-breakpoint
ALTER TABLE "run_event_waits" ADD CONSTRAINT "run_event_waits_kind_chk" CHECK ("kind" IN ('event','next_events'));