CREATE TABLE "vision_measure_triggers" (
	"measure_id" text,
	"trigger_key" text,
	"handled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "vision_measure_triggers_pkey" PRIMARY KEY("measure_id","trigger_key")
);--> statement-breakpoint
ALTER TABLE "vision_measure_values" ADD COLUMN "sources" jsonb;--> statement-breakpoint
ALTER TABLE "vision_measures" ADD COLUMN "window_seconds" integer;--> statement-breakpoint
ALTER TABLE "vision_measures" ADD COLUMN "record_schedule_id" text;--> statement-breakpoint
ALTER TABLE "visions" ADD COLUMN "last_activated_at" timestamp with time zone;--> statement-breakpoint
-- An active Vision became active no earlier than its creation.
UPDATE "visions" SET "last_activated_at" = "created_at" AT TIME ZONE 'UTC' WHERE "status" = 'active';--> statement-breakpoint
-- A catalog measure counts in its catalog unit, and is better in its catalog direction.
UPDATE "vision_measures" SET "unit" = catalog.unit, "direction" = catalog.direction FROM (VALUES ('build_finish_rate', '%', 'up'), ('task_lead_time', 'hours', 'down'), ('open_bugs', 'count', 'down'), ('released_tasks', 'count', 'up')) AS catalog(source, unit, direction) WHERE "vision_measures"."source" = catalog.source;--> statement-breakpoint
CREATE UNIQUE INDEX "vision_measures_record_schedule_uidx" ON "vision_measures" ("record_schedule_id");--> statement-breakpoint
ALTER TABLE "vision_measure_triggers" ADD CONSTRAINT "vision_measure_triggers_measure_id_vision_measures_id_fkey" FOREIGN KEY ("measure_id") REFERENCES "vision_measures"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "vision_measures" ADD CONSTRAINT "vision_measures_window_check" CHECK ("window_seconds" > 0);