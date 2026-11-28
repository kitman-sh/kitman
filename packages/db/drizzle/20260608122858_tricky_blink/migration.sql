CREATE TABLE IF NOT EXISTS "proposal_applications" (
	"id" text PRIMARY KEY,
	"proposal_id" text NOT NULL,
	"revision_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"target_version_before" text,
	"target_version_after" text,
	"revert_of_application_id" text,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proposal_checks" (
	"id" text PRIMARY KEY,
	"proposal_id" text NOT NULL,
	"revision_id" text,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"summary" text NOT NULL,
	"details_json" jsonb DEFAULT '{}' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proposal_comments" (
	"id" text PRIMARY KEY,
	"proposal_id" text NOT NULL,
	"revision_id" text,
	"body" text NOT NULL,
	"anchor_json" jsonb,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proposal_revisions" (
	"id" text PRIMARY KEY,
	"proposal_id" text NOT NULL,
	"revision_number" integer NOT NULL,
	"payload_json" jsonb NOT NULL,
	"rendered_diff_json" jsonb NOT NULL,
	"risk_summary_json" jsonb NOT NULL,
	"created_by_actor_type" text NOT NULL,
	"created_by_actor_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proposals" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text,
	"task_id" text,
	"target_type" text NOT NULL,
	"target_id" text,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"status" text DEFAULT 'proposed' NOT NULL,
	"risk_level" text NOT NULL,
	"approval_policy_json" jsonb NOT NULL,
	"proposed_by_actor_type" text NOT NULL,
	"proposed_by_actor_id" text NOT NULL,
	"delegated_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_applications_proposal_created_idx" ON "proposal_applications" ("proposal_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_applications_target_created_idx" ON "proposal_applications" ("target_type","target_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_applications_revert_of_idx" ON "proposal_applications" ("revert_of_application_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_checks_proposal_status_idx" ON "proposal_checks" ("proposal_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_checks_revision_status_idx" ON "proposal_checks" ("revision_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_checks_kind_status_idx" ON "proposal_checks" ("kind","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_comments_proposal_created_idx" ON "proposal_comments" ("proposal_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_comments_revision_created_idx" ON "proposal_comments" ("revision_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "proposal_revisions_proposal_revision_uidx" ON "proposal_revisions" ("proposal_id","revision_number");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_revisions_proposal_created_idx" ON "proposal_revisions" ("proposal_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposals_workspace_status_created_idx" ON "proposals" ("workspace_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposals_project_status_created_idx" ON "proposals" ("project_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposals_task_created_idx" ON "proposals" ("task_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposals_target_status_idx" ON "proposals" ("target_type","target_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposals_proposed_by_actor_idx" ON "proposals" ("proposed_by_actor_type","proposed_by_actor_id");--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_applications" ADD CONSTRAINT "proposal_applications_proposal_id_proposals_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_applications" ADD CONSTRAINT "proposal_applications_revision_id_proposal_revisions_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "proposal_revisions"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_checks" ADD CONSTRAINT "proposal_checks_proposal_id_proposals_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_checks" ADD CONSTRAINT "proposal_checks_revision_id_proposal_revisions_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "proposal_revisions"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_comments" ADD CONSTRAINT "proposal_comments_proposal_id_proposals_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_comments" ADD CONSTRAINT "proposal_comments_revision_id_proposal_revisions_id_fkey" FOREIGN KEY ("revision_id") REFERENCES "proposal_revisions"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposal_revisions" ADD CONSTRAINT "proposal_revisions_proposal_id_proposals_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposals" ADD CONSTRAINT "proposals_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "proposals" ADD CONSTRAINT "proposals_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
