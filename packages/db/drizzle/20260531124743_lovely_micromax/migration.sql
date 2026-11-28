CREATE TABLE "task_dependencies" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"blocking_project_id" text NOT NULL,
	"blocking_task_id" text NOT NULL,
	"state" text DEFAULT 'unsatisfied' NOT NULL,
	"reason" text,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"waived_by_actor_type" text,
	"waived_by_actor_id" text,
	"waived_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "task_dependencies_task_state_idx" ON "task_dependencies" ("task_id","state");--> statement-breakpoint
CREATE INDEX "task_dependencies_blocking_task_state_idx" ON "task_dependencies" ("blocking_task_id","state");--> statement-breakpoint
CREATE INDEX "task_dependencies_project_id_idx" ON "task_dependencies" ("project_id");--> statement-breakpoint
CREATE INDEX "task_dependencies_blocking_project_id_idx" ON "task_dependencies" ("blocking_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_dependencies_task_blocking_task_uidx" ON "task_dependencies" ("task_id","blocking_task_id");--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_blocking_project_id_projects_id_fkey" FOREIGN KEY ("blocking_project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_blocking_task_id_tasks_id_fkey" FOREIGN KEY ("blocking_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_task_project_fkey" FOREIGN KEY ("task_id","project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_blocking_task_project_fkey" FOREIGN KEY ("blocking_task_id","blocking_project_id") REFERENCES "tasks"("id","project_id") ON DELETE CASCADE;
