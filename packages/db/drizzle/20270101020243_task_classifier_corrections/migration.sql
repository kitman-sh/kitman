CREATE TABLE "task_classifier_corrections" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"task_id" text NOT NULL,
	"classifier_id" text NOT NULL,
	"classifier_revision" integer NOT NULL,
	"revision" integer NOT NULL,
	"tags_json" jsonb,
	"by" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_classifier_corrections_task_classifier_revision_unique" UNIQUE("task_id","classifier_id","revision"),
	CONSTRAINT "task_classifier_corrections_classifier_revision_check" CHECK ("classifier_revision" >= 1),
	CONSTRAINT "task_classifier_corrections_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "task_classifier_corrections_tags_array_check" CHECK ("tags_json" IS NULL OR (jsonb_typeof("tags_json") = 'array' AND jsonb_array_length("tags_json") >= 1))
);
--> statement-breakpoint
CREATE INDEX "task_classifier_corrections_workspace_idx" ON "task_classifier_corrections" ("workspace_id");--> statement-breakpoint
CREATE INDEX "task_classifier_corrections_task_classifier_idx" ON "task_classifier_corrections" ("task_id","classifier_id");--> statement-breakpoint
ALTER TABLE "task_classifier_corrections" ADD CONSTRAINT "task_classifier_corrections_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_classifier_corrections" ADD CONSTRAINT "task_classifier_corrections_task_workspace_fkey" FOREIGN KEY ("task_id","workspace_id") REFERENCES "tasks"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_classifier_corrections" ADD CONSTRAINT "task_classifier_corrections_classifier_workspace_fkey" FOREIGN KEY ("classifier_id","workspace_id") REFERENCES "classifiers"("id","workspace_id") ON DELETE CASCADE;