CREATE TABLE "admission_holds" (
	"scope" text PRIMARY KEY DEFAULT 'control_plane',
	"reason" text NOT NULL,
	"held_by" text NOT NULL,
	"held_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "admission_holds_scope_chk" CHECK ("scope" = 'control_plane')
);--> statement-breakpoint
CREATE TABLE "event_dispatches" (
	"event_id" text PRIMARY KEY,
	"position" bigint GENERATED ALWAYS AS IDENTITY (sequence name "event_dispatches_position_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"queued_at" timestamp,
	"dispatched_at" timestamp,
	"pickup_json" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX "event_dispatches_queue_idx" ON "event_dispatches" ("position") WHERE "queued_at" IS NOT NULL AND "dispatched_at" IS NULL;--> statement-breakpoint
ALTER TABLE "event_dispatches" ADD CONSTRAINT "event_dispatches_event_id_events_id_fkey" FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE;