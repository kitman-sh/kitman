CREATE TABLE "runner_room_entries" (
	"runner_id" text,
	"entry_key" text,
	"work_unit_id" text,
	"unclaimed_id" text,
	"run_id" text,
	"repo_binding_id" text,
	"step" text,
	"kind" text NOT NULL,
	"backend" text NOT NULL,
	"expected_memory_mib" double precision NOT NULL,
	"may_use_memory_mib" double precision,
	"auto_started_at" timestamp,
	"waited_for" text,
	"started_at" timestamp,
	"held_reason" text,
	"first_seen_at" timestamp NOT NULL,
	"last_seen_at" timestamp NOT NULL,
	CONSTRAINT "runner_room_entries_pkey" PRIMARY KEY("runner_id","entry_key")
);
--> statement-breakpoint
CREATE TABLE "runner_room_environments" (
	"runner_id" text,
	"env_key" text,
	"work_unit_id" text,
	"unclaimed_id" text,
	"environment" text,
	"kind" text NOT NULL,
	"backend" text NOT NULL,
	"expected_memory_mib" double precision NOT NULL,
	"peak_memory_mib" double precision,
	"may_use_memory_mib" double precision,
	"started_at" timestamp NOT NULL,
	"ended_at" timestamp,
	CONSTRAINT "runner_room_environments_pkey" PRIMARY KEY("runner_id","env_key")
);
--> statement-breakpoint
CREATE TABLE "runner_room_peaks" (
	"runner_id" text PRIMARY KEY,
	"highest_expected_mib" double precision DEFAULT 0 NOT NULL,
	"highest_expected_may_use_mib" double precision,
	"highest_expected_at" timestamp,
	"highest_real_mib" double precision DEFAULT 0 NOT NULL,
	"highest_real_may_use_mib" double precision,
	"highest_real_at" timestamp,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "runner_room_entries_runner_last_seen_idx" ON "runner_room_entries" ("runner_id","last_seen_at");--> statement-breakpoint
CREATE INDEX "runner_room_entries_runner_work_unit_idx" ON "runner_room_entries" ("runner_id","work_unit_id");--> statement-breakpoint
CREATE INDEX "runner_room_entries_last_seen_idx" ON "runner_room_entries" ("last_seen_at");--> statement-breakpoint
CREATE INDEX "runner_room_environments_runner_started_idx" ON "runner_room_environments" ("runner_id","started_at");--> statement-breakpoint
CREATE INDEX "runner_room_environments_runner_env_idx" ON "runner_room_environments" ("runner_id","environment");--> statement-breakpoint
CREATE INDEX "runner_room_environments_runner_work_unit_idx" ON "runner_room_environments" ("runner_id","work_unit_id");--> statement-breakpoint
CREATE INDEX "runner_room_environments_started_idx" ON "runner_room_environments" ("started_at");--> statement-breakpoint
ALTER TABLE "runner_room_entries" ADD CONSTRAINT "runner_room_entries_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_room_entries" ADD CONSTRAINT "runner_room_entries_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_room_environments" ADD CONSTRAINT "runner_room_environments_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_room_peaks" ADD CONSTRAINT "runner_room_peaks_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;