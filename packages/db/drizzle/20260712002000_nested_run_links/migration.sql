CREATE TABLE "run_links" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "parent_project_id" text,
  "child_project_id" text,
  "root_run_id" text NOT NULL,
  "parent_run_kind" text NOT NULL,
  "parent_run_id" text NOT NULL,
  "child_run_kind" text NOT NULL,
  "child_run_id" text NOT NULL,
  "mode" text NOT NULL,
  "parent_task_id" text NOT NULL,
  "child_task_id" text NOT NULL,
  "task_mode" text NOT NULL,
  "parent_authority_json" jsonb NOT NULL,
  "child_authority_json" jsonb NOT NULL,
  "parent_budget_json" jsonb NOT NULL,
  "child_budget_json" jsonb NOT NULL,
  "wait_id" text,
  "created_by_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "run_links_not_self_check" CHECK ("parent_run_id" <> "child_run_id" OR "parent_run_kind" <> "child_run_kind"),
  CONSTRAINT "run_links_mode_check" CHECK ("mode" IN ('awaited', 'detached')),
  CONSTRAINT "run_links_task_mode_check" CHECK ("task_mode" IN ('inherited', 'delegated')),
  CONSTRAINT "run_links_run_kind_check" CHECK ("parent_run_kind" IN ('loop_run', 'agent_run') AND "child_run_kind" IN ('loop_run', 'agent_run')),
  CONSTRAINT "run_links_awaited_wait_check" CHECK ("mode" <> 'awaited' OR "wait_id" IS NOT NULL),
  CONSTRAINT "run_links_detached_wait_check" CHECK ("mode" <> 'detached' OR "wait_id" IS NULL)
);
--> statement-breakpoint
CREATE INDEX "run_links_parent_created_idx" ON "run_links" USING btree ("parent_run_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "run_links_child_created_idx" ON "run_links" USING btree ("child_run_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "run_links_root_mode_idx" ON "run_links" USING btree ("root_run_id", "mode", "created_at", "id");
--> statement-breakpoint
CREATE UNIQUE INDEX "run_links_parent_child_uidx" ON "run_links" USING btree ("parent_run_kind", "parent_run_id", "child_run_kind", "child_run_id");
--> statement-breakpoint
ALTER TABLE "run_links" ADD CONSTRAINT "run_links_parent_project_fkey" FOREIGN KEY ("parent_project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_links" ADD CONSTRAINT "run_links_child_project_fkey" FOREIGN KEY ("child_project_id") REFERENCES "projects"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "run_links" ADD CONSTRAINT "run_links_wait_fkey" FOREIGN KEY ("wait_id") REFERENCES "waits"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER run_links_immutable_trg BEFORE UPDATE OR DELETE ON "run_links" FOR EACH ROW EXECUTE FUNCTION kitman_reject_immutable_mutation();
