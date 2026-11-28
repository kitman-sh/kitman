CREATE TABLE "task_placements" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"task_id" text NOT NULL,
	"task_view_id" text NOT NULL,
	"role" text DEFAULT 'participant' NOT NULL,
	"column_key" text,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_by_loop_run_id" text,
	"created_by_loop_step_key" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_placements_role_check" CHECK ("role" IN ('owner', 'participant', 'observer')),
	CONSTRAINT "task_placements_position_check" CHECK ("position" >= 0)
);
--> statement-breakpoint
CREATE TABLE "task_profiles" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"execution_mode" text DEFAULT 'executable' NOT NULL,
	"default_status" text DEFAULT 'incoming' NOT NULL,
	"allowed_statuses_json" jsonb DEFAULT '["incoming","backlog","ready","queued","planning","in_progress","blocked","review","done","archived"]' NOT NULL,
	"claimable_by_agents" boolean DEFAULT true NOT NULL,
	"visible_on_boards_by_default" boolean DEFAULT true NOT NULL,
	"allowed_relation_kinds_json" jsonb DEFAULT '["contains","implements","relates_to","duplicates"]' NOT NULL,
	"required_fields_json" jsonb DEFAULT '[]' NOT NULL,
	"rollup_policy" text DEFAULT 'none' NOT NULL,
	"automation_hooks_json" jsonb DEFAULT '[]' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_profiles_execution_mode_check" CHECK ("execution_mode" IN ('executable', 'container', 'reference')),
	CONSTRAINT "task_profiles_rollup_policy_check" CHECK ("rollup_policy" IN ('none', 'children_progress', 'children_status'))
);
--> statement-breakpoint
CREATE TABLE "task_relations" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"from_task_id" text NOT NULL,
	"to_task_id" text NOT NULL,
	"kind" text NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_by_loop_run_id" text,
	"created_by_loop_step_key" text,
	"metadata_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_relations_kind_check" CHECK ("kind" IN ('contains', 'implements', 'relates_to', 'duplicates')),
	CONSTRAINT "task_relations_no_self_check" CHECK ("from_task_id" <> "to_task_id")
);
--> statement-breakpoint
CREATE TABLE "task_views" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_id" text,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"query_json" jsonb DEFAULT '{}' NOT NULL,
	"columns_json" jsonb DEFAULT '[]' NOT NULL,
	"ordering_json" jsonb,
	"visibility_json" jsonb DEFAULT '{}' NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_views_scope_type_check" CHECK ("scope_type" IN ('workspace', 'project', 'team', 'agent', 'custom')),
	CONSTRAINT "task_views_kind_check" CHECK ("kind" IN ('project_board', 'team_board', 'initiative', 'agent_queue', 'report', 'custom')),
	CONSTRAINT "task_views_scope_id_check" CHECK ("scope_type" NOT IN ('project', 'team', 'agent') OR "scope_id" IS NOT NULL),
	CONSTRAINT "task_views_project_board_scope_check" CHECK ("kind" <> 'project_board' OR ("scope_type" = 'project' AND "scope_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "profile_id" text;--> statement-breakpoint
INSERT INTO "task_views" (
	"id",
	"workspace_id",
	"scope_type",
	"scope_id",
	"kind",
	"name",
	"query_json",
	"columns_json",
	"ordering_json",
	"visibility_json",
	"created_by_actor_type",
	"created_by_actor_id",
	"created_at",
	"updated_at"
)
SELECT
	'project-board:' || "projects"."id",
	"projects"."workspace_id",
	'project',
	"projects"."id",
	'project_board',
	'Project Board',
	'{}'::jsonb,
	'[
		{"key":"incoming","title":"Incoming","status":"incoming"},
		{"key":"backlog","title":"Backlog","status":"backlog"},
		{"key":"ready","title":"Ready","status":"ready"},
		{"key":"queued","title":"Queued","status":"queued"},
		{"key":"planning","title":"Planning","status":"planning"},
		{"key":"in_progress","title":"In Progress","status":"in_progress"},
		{"key":"blocked","title":"Blocked","status":"blocked"},
		{"key":"review","title":"Review","status":"review"},
		{"key":"done","title":"Done","status":"done"}
	]'::jsonb,
	'{"field":"position","direction":"asc"}'::jsonb,
	'{}'::jsonb,
	'agent',
	'migration:task-composition-db-schema',
	now(),
	now()
FROM "projects";--> statement-breakpoint
INSERT INTO "task_placements" (
	"id",
	"workspace_id",
	"task_id",
	"task_view_id",
	"role",
	"column_key",
	"position",
	"created_by_actor_type",
	"created_by_actor_id",
	"metadata_json",
	"created_at",
	"updated_at"
)
SELECT
	'owner-placement:' || "tasks"."id",
	"tasks"."workspace_id",
	"tasks"."id",
	'project-board:' || "tasks"."project_id",
	'owner',
	CASE WHEN "tasks"."status" = 'archived' THEN NULL ELSE "tasks"."status" END,
	"tasks"."board_position",
	'agent',
	'migration:task-composition-db-schema',
	'{}'::jsonb,
	now(),
	now()
FROM "tasks";--> statement-breakpoint
CREATE INDEX "task_placements_task_id_idx" ON "task_placements" ("task_id");--> statement-breakpoint
CREATE INDEX "task_placements_task_view_id_idx" ON "task_placements" ("task_view_id");--> statement-breakpoint
CREATE INDEX "task_placements_view_column_position_idx" ON "task_placements" ("task_view_id","column_key","position","id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_placements_task_view_uidx" ON "task_placements" ("task_id","task_view_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_placements_owner_task_uidx" ON "task_placements" ("task_id") WHERE "role" = 'owner';--> statement-breakpoint
CREATE INDEX "task_profiles_workspace_id_idx" ON "task_profiles" ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_profiles_id_workspace_id_uidx" ON "task_profiles" ("id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_profiles_workspace_key_uidx" ON "task_profiles" ("workspace_id","key");--> statement-breakpoint
CREATE INDEX "task_relations_from_task_idx" ON "task_relations" ("from_task_id");--> statement-breakpoint
CREATE INDEX "task_relations_to_task_idx" ON "task_relations" ("to_task_id");--> statement-breakpoint
CREATE INDEX "task_relations_kind_idx" ON "task_relations" ("kind");--> statement-breakpoint
CREATE UNIQUE INDEX "task_relations_from_to_kind_uidx" ON "task_relations" ("from_task_id","to_task_id","kind");--> statement-breakpoint
CREATE INDEX "task_views_workspace_kind_idx" ON "task_views" ("workspace_id","kind");--> statement-breakpoint
CREATE INDEX "task_views_scope_idx" ON "task_views" ("scope_type","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_views_id_workspace_id_uidx" ON "task_views" ("id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_views_project_board_scope_uidx" ON "task_views" ("workspace_id","scope_type","scope_id") WHERE "kind" = 'project_board';--> statement-breakpoint
CREATE INDEX "tasks_profile_id_idx" ON "tasks" ("profile_id");--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_id_workspace_id_uidx" ON "tasks" ("id","workspace_id");--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_task_view_id_task_views_id_fkey" FOREIGN KEY ("task_view_id") REFERENCES "task_views"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_task_workspace_fkey" FOREIGN KEY ("task_id","workspace_id") REFERENCES "tasks"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_placements" ADD CONSTRAINT "task_placements_view_workspace_fkey" FOREIGN KEY ("task_view_id","workspace_id") REFERENCES "task_views"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_from_task_id_tasks_id_fkey" FOREIGN KEY ("from_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_to_task_id_tasks_id_fkey" FOREIGN KEY ("to_task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_from_task_workspace_fkey" FOREIGN KEY ("from_task_id","workspace_id") REFERENCES "tasks"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_relations" ADD CONSTRAINT "task_relations_to_task_workspace_fkey" FOREIGN KEY ("to_task_id","workspace_id") REFERENCES "tasks"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_profile_id_task_profiles_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "task_profiles"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_profile_workspace_fkey" FOREIGN KEY ("profile_id","workspace_id") REFERENCES "task_profiles"("id","workspace_id");
