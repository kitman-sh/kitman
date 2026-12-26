CREATE TABLE "run_integration_branches" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"repo_binding_id" text NOT NULL,
	"branch" text NOT NULL,
	"base_branch" text NOT NULL,
	"base_revision" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "run_integration_branches_run_repo_uidx" ON "run_integration_branches" ("run_id","repo_binding_id");--> statement-breakpoint
CREATE INDEX "run_integration_branches_repo_branch_idx" ON "run_integration_branches" ("repo_binding_id","branch");--> statement-breakpoint
ALTER TABLE "run_integration_branches" ADD CONSTRAINT "run_integration_branches_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "run_integration_branches" ADD CONSTRAINT "run_integration_branches_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
CREATE TRIGGER "run_integration_branches_workspace_fence" BEFORE INSERT ON "run_integration_branches" FOR EACH ROW EXECUTE FUNCTION kitman_fence_erased_workspace();
