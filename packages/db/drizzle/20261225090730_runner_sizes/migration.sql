CREATE TABLE "runner_sizes" (
	"runner_id" text,
	"id" text,
	"repo_binding_id" text,
	"work_unit_id" text,
	"environment" text NOT NULL,
	"kind" text NOT NULL,
	"check_name" text,
	"peak_memory_mib" double precision NOT NULL,
	"cpu_millis" double precision NOT NULL,
	"duration_millis" double precision NOT NULL,
	"partial" boolean NOT NULL,
	"ended_at" timestamp NOT NULL,
	CONSTRAINT "runner_sizes_pkey" PRIMARY KEY("runner_id","id"),
	CONSTRAINT "runner_sizes_check_name" CHECK (("kind" = 'check') = ("check_name" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX "runner_sizes_key_idx" ON "runner_sizes" ("runner_id","repo_binding_id","kind","check_name","ended_at","id");--> statement-breakpoint
CREATE INDEX "runner_sizes_repo_binding_idx" ON "runner_sizes" ("repo_binding_id");--> statement-breakpoint
CREATE INDEX "runner_sizes_ended_idx" ON "runner_sizes" ("ended_at");--> statement-breakpoint
ALTER TABLE "runner_sizes" ADD CONSTRAINT "runner_sizes_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_sizes" ADD CONSTRAINT "runner_sizes_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;