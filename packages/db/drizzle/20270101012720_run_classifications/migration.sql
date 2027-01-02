CREATE TABLE "classifier_model_cache" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"classifier_id" text NOT NULL,
	"classifier_revision" integer NOT NULL,
	"visibility_partition" text NOT NULL,
	"input_hash" text NOT NULL,
	"status" text NOT NULL,
	"tags_json" jsonb,
	"tentative_tags_json" jsonb,
	"reason" text,
	"model" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "classifier_model_cache_key_unique" UNIQUE("classifier_id","classifier_revision","visibility_partition","input_hash"),
	CONSTRAINT "classifier_model_cache_revision_check" CHECK ("classifier_revision" >= 1),
	CONSTRAINT "classifier_model_cache_status_check" CHECK ("status" IN ('tags', 'unsure')),
	CONSTRAINT "classifier_model_cache_tags_array_check" CHECK ("tags_json" IS NULL OR jsonb_typeof("tags_json") = 'array'),
	CONSTRAINT "classifier_model_cache_tentative_tags_array_check" CHECK ("tentative_tags_json" IS NULL OR jsonb_typeof("tentative_tags_json") = 'array')
);
--> statement-breakpoint
CREATE TABLE "run_classifications" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"classifier_id" text NOT NULL,
	"classifier_name" text NOT NULL,
	"classifier_revision" integer NOT NULL,
	"input_hash" text NOT NULL,
	"base_input_hash" text,
	"head_sha" text,
	"excerpt" text NOT NULL,
	"mode" text NOT NULL,
	"step_attempt_id" text,
	"status" text NOT NULL,
	"tags_json" jsonb,
	"unknown_reason" text,
	"reason" text,
	"tentative_tags_json" jsonb,
	"model" text,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_classifications_run_classifier_input_unique" UNIQUE("run_id","classifier_id","input_hash"),
	CONSTRAINT "run_classifications_revision_check" CHECK ("classifier_revision" >= 1),
	CONSTRAINT "run_classifications_excerpt_check" CHECK ("excerpt" IN ('included', 'left_out', 'none')),
	CONSTRAINT "run_classifications_mode_check" CHECK ("mode" IN ('live', 'shadow')),
	CONSTRAINT "run_classifications_status_check" CHECK ("status" IN ('pending', 'tags', 'unknown')),
	CONSTRAINT "run_classifications_unknown_reason_check" CHECK ("unknown_reason" IS NULL OR "unknown_reason" IN ('unsure', 'invalid_output', 'step_failed')),
	CONSTRAINT "run_classifications_tags_array_check" CHECK ("tags_json" IS NULL OR jsonb_typeof("tags_json") = 'array'),
	CONSTRAINT "run_classifications_tentative_tags_array_check" CHECK ("tentative_tags_json" IS NULL OR jsonb_typeof("tentative_tags_json") = 'array')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "runs_id_workspace_uidx" ON "runs" ("id","workspace_id");--> statement-breakpoint
CREATE INDEX "classifier_model_cache_workspace_idx" ON "classifier_model_cache" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "classifiers_id_workspace_uidx" ON "classifiers" ("id","workspace_id");--> statement-breakpoint
CREATE INDEX "run_classifications_workspace_idx" ON "run_classifications" ("workspace_id");--> statement-breakpoint
CREATE INDEX "run_classifications_step_attempt_idx" ON "run_classifications" ("step_attempt_id");--> statement-breakpoint
CREATE INDEX "run_classifications_run_classifier_rev_idx" ON "run_classifications" ("run_id","classifier_id","classifier_revision");--> statement-breakpoint
CREATE INDEX "run_classifications_run_classifier_rev_head_base_idx" ON "run_classifications" ("run_id","classifier_id","classifier_revision","head_sha","base_input_hash");--> statement-breakpoint
ALTER TABLE "classifier_model_cache" ADD CONSTRAINT "classifier_model_cache_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "classifier_model_cache" ADD CONSTRAINT "classifier_model_cache_classifier_workspace_fkey" FOREIGN KEY ("classifier_id","workspace_id") REFERENCES "classifiers"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_classifications" ADD CONSTRAINT "run_classifications_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_classifications" ADD CONSTRAINT "run_classifications_step_attempt_id_step_attempts_id_fkey" FOREIGN KEY ("step_attempt_id") REFERENCES "step_attempts"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "run_classifications" ADD CONSTRAINT "run_classifications_run_workspace_fkey" FOREIGN KEY ("run_id","workspace_id") REFERENCES "runs"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_classifications" ADD CONSTRAINT "run_classifications_classifier_workspace_fkey" FOREIGN KEY ("classifier_id","workspace_id") REFERENCES "classifiers"("id","workspace_id") ON DELETE CASCADE;