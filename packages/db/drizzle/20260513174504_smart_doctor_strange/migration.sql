CREATE TABLE "agent_team_memberships" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "memories" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"content" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"confidence" text DEFAULT 'medium' NOT NULL,
	"source_type" text,
	"source_id" text,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"approved_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_stacks" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"stack_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"source_type" text DEFAULT 'manual' NOT NULL,
	"source_external_id" text,
	"default_status_mapping_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stacks" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"technologies_json" jsonb DEFAULT '{}' NOT NULL,
	"architecture_notes" text,
	"coding_conventions" text,
	"testing_conventions" text,
	"deployment_notes" text,
	"agent_instructions" text,
	"do_not_do" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "work_items" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"type" text DEFAULT 'task' NOT NULL,
	"status" text DEFAULT 'backlog' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"acceptance_criteria_json" jsonb DEFAULT '[]' NOT NULL,
	"tags_json" jsonb DEFAULT '[]' NOT NULL,
	"source_type" text,
	"source_external_id" text,
	"source_url" text,
	"assigned_to_user_id" text,
	"created_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "agent_team_memberships_workspace_id_idx" ON "agent_team_memberships" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_team_memberships_team_agent_uidx" ON "agent_team_memberships" ("team_id","agent_id");--> statement-breakpoint
CREATE INDEX "memories_workspace_id_idx" ON "memories" ("workspace_id");--> statement-breakpoint
CREATE INDEX "memories_scope_idx" ON "memories" ("scope_type","scope_id");--> statement-breakpoint
CREATE INDEX "memories_status_idx" ON "memories" ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "project_stacks_project_stack_uidx" ON "project_stacks" ("project_id","stack_id");--> statement-breakpoint
CREATE INDEX "projects_workspace_id_idx" ON "projects" ("workspace_id");--> statement-breakpoint
CREATE INDEX "projects_team_id_idx" ON "projects" ("team_id");--> statement-breakpoint
CREATE UNIQUE INDEX "projects_workspace_slug_uidx" ON "projects" ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "stacks_workspace_id_idx" ON "stacks" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stacks_workspace_slug_uidx" ON "stacks" ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "work_items_workspace_id_idx" ON "work_items" ("workspace_id");--> statement-breakpoint
CREATE INDEX "work_items_project_id_idx" ON "work_items" ("project_id");--> statement-breakpoint
CREATE INDEX "work_items_status_idx" ON "work_items" ("status");--> statement-breakpoint
CREATE INDEX "work_items_source_idx" ON "work_items" ("source_type","source_external_id");--> statement-breakpoint
ALTER TABLE "project_stacks" ADD CONSTRAINT "project_stacks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_stacks" ADD CONSTRAINT "project_stacks_stack_id_stacks_id_fkey" FOREIGN KEY ("stack_id") REFERENCES "stacks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;