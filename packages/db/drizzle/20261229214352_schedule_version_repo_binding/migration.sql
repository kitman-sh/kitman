ALTER TABLE "schedule_versions" ADD COLUMN "repo_binding_id" text;--> statement-breakpoint
ALTER TABLE "schedule_versions" ADD CONSTRAINT "schedule_versions_repo_binding_id_repo_bindings_id_fk" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE restrict ON UPDATE no action;
