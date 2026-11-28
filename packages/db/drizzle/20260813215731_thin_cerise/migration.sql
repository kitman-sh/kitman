CREATE TABLE "project_kit_policy_overrides" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"workspace_kit_assignment_id" text NOT NULL,
	"kind" text DEFAULT 'opt_out' NOT NULL,
	"reason" text,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "project_kit_policy_overrides_kind_check" CHECK ("kind" = 'opt_out')
);
--> statement-breakpoint
ALTER TABLE "project_kits" ADD COLUMN "workspace_id" text;--> statement-breakpoint
ALTER TABLE "project_kits" ADD COLUMN "provenance" text DEFAULT 'explicit' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_kits" ADD COLUMN "workspace_kit_assignment_id" text;--> statement-breakpoint
ALTER TABLE "project_kits" ADD COLUMN "policy_revision" integer;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD COLUMN "mode" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD COLUMN "created_by_actor_type" text;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD COLUMN "created_by_actor_id" text;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD COLUMN "updated_at" timestamp DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "project_kits" AS attachment
SET "workspace_id" = project."workspace_id"
FROM "projects" AS project
WHERE project."id" = attachment."project_id";--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "project_kits" AS attachment
    LEFT JOIN "projects" AS project ON project."id" = attachment."project_id"
    LEFT JOIN "kits" AS kit ON kit."id" = attachment."kit_id"
    WHERE attachment."workspace_id" IS NULL
       OR kit."workspace_id" <> attachment."workspace_id"
  ) THEN
    RAISE EXCEPTION 'ProjectKit workspace backfill is incomplete or crosses a Workspace boundary';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "project_kits" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "kits_id_workspace_id_uidx" ON "kits" ("id","workspace_id");--> statement-breakpoint
CREATE INDEX "project_kit_policy_overrides_workspace_idx" ON "project_kit_policy_overrides" ("workspace_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_kit_policy_overrides_project_assignment_uidx" ON "project_kit_policy_overrides" ("project_id","workspace_kit_assignment_id");--> statement-breakpoint
CREATE INDEX "project_kits_workspace_assignment_idx" ON "project_kits" ("workspace_id","workspace_kit_assignment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_kit_assignments_id_workspace_id_uidx" ON "workspace_kit_assignments" ("id","workspace_id");--> statement-breakpoint
ALTER TABLE "project_kit_policy_overrides" ADD CONSTRAINT "project_kit_policy_overrides_project_workspace_fkey" FOREIGN KEY ("project_id","workspace_id") REFERENCES "projects"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kit_policy_overrides" ADD CONSTRAINT "project_kit_policy_overrides_assignment_workspace_fkey" FOREIGN KEY ("workspace_kit_assignment_id","workspace_id") REFERENCES "workspace_kit_assignments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_project_workspace_fkey" FOREIGN KEY ("project_id","workspace_id") REFERENCES "projects"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_kit_workspace_fkey" FOREIGN KEY ("kit_id","workspace_id") REFERENCES "kits"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_assignment_workspace_fkey" FOREIGN KEY ("workspace_kit_assignment_id","workspace_id") REFERENCES "workspace_kit_assignments"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD CONSTRAINT "workspace_kit_assignments_kit_workspace_fkey" FOREIGN KEY ("kit_id","workspace_id") REFERENCES "kits"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_provenance_check" CHECK ("provenance" IN ('explicit', 'workspace_default', 'workspace_mandatory'));--> statement-breakpoint
ALTER TABLE "project_kits" ADD CONSTRAINT "project_kits_policy_provenance_check" CHECK (("provenance" = 'explicit' AND "workspace_kit_assignment_id" IS NULL AND "policy_revision" IS NULL) OR ("provenance" IN ('workspace_default', 'workspace_mandatory') AND "workspace_kit_assignment_id" IS NOT NULL AND "policy_revision" > 0));--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD CONSTRAINT "workspace_kit_assignments_mode_check" CHECK ("mode" IN ('default', 'mandatory'));--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD CONSTRAINT "workspace_kit_assignments_revision_check" CHECK ("revision" > 0);--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD CONSTRAINT "workspace_kit_assignments_actor_check" CHECK (("created_by_actor_type" IS NULL) = ("created_by_actor_id" IS NULL));

-- Rollback compatibility: this migration is additive. The preceding application version ignores the new
-- table and columns, so application rollback is safe without destructive schema reversal. Existing
-- workspace assignments remain defaults and existing ProjectKit rows remain explicit attachments.
