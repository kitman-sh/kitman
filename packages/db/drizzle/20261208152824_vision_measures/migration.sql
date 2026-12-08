CREATE TABLE "vision_measure_values" (
	"id" text PRIMARY KEY,
	"measure_id" text NOT NULL,
	"value" double precision NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL,
	"sequence" integer NOT NULL,
	"recorder_type" text NOT NULL,
	"recorder_id" text NOT NULL
);--> statement-breakpoint
CREATE TABLE "vision_measures" (
	"id" text PRIMARY KEY,
	"vision_id" text NOT NULL,
	"name" text NOT NULL,
	"unit" text NOT NULL,
	"direction" text NOT NULL,
	"target" double precision NOT NULL,
	"baseline" double precision,
	"source" text NOT NULL,
	"value_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "vision_measures_name_check" CHECK (char_length("name") BETWEEN 1 AND 120),
	CONSTRAINT "vision_measures_direction_check" CHECK ("direction" IN ('up', 'down')),
	CONSTRAINT "vision_measures_source_check" CHECK ("source" IN ('recorded', 'build_finish_rate', 'task_lead_time', 'open_bugs', 'released_tasks'))
);--> statement-breakpoint
ALTER TABLE "visions" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
-- A Vision active, paused, completed or canceled before measures existed became active no earlier than its creation.
UPDATE "visions" SET "activated_at" = "created_at" AT TIME ZONE 'UTC' WHERE "status" IN ('active', 'paused', 'completed', 'canceled');--> statement-breakpoint
CREATE INDEX "vision_measure_values_measure_at_idx" ON "vision_measure_values" ("measure_id","at","recorded_at","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "vision_measure_values_measure_sequence_uidx" ON "vision_measure_values" ("measure_id","sequence");--> statement-breakpoint
CREATE UNIQUE INDEX "vision_measures_vision_name_uidx" ON "vision_measures" ("vision_id","name");--> statement-breakpoint
ALTER TABLE "vision_measure_values" ADD CONSTRAINT "vision_measure_values_measure_id_vision_measures_id_fkey" FOREIGN KEY ("measure_id") REFERENCES "vision_measures"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "vision_measures" ADD CONSTRAINT "vision_measures_vision_id_visions_id_fkey" FOREIGN KEY ("vision_id") REFERENCES "visions"("id") ON DELETE CASCADE;