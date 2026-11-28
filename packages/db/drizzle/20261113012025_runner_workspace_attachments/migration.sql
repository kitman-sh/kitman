CREATE TABLE "runner_workspace_attachments" (
	"runner_id" text,
	"workspace_id" text,
	"attached_by_user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "runner_workspace_attachments_pkey" PRIMARY KEY("runner_id","workspace_id")
);--> statement-breakpoint
ALTER TABLE "work_units" DROP CONSTRAINT "work_units_lease_replica_workspace_fkey";--> statement-breakpoint
CREATE INDEX "runner_workspace_attachments_workspace_idx" ON "runner_workspace_attachments" ("workspace_id");--> statement-breakpoint
ALTER TABLE "runner_workspace_attachments" ADD CONSTRAINT "runner_workspace_attachments_runner_id_runners_id_fkey" FOREIGN KEY ("runner_id") REFERENCES "runners"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_workspace_attachments" ADD CONSTRAINT "runner_workspace_attachments_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "runner_workspace_attachments" ADD CONSTRAINT "runner_workspace_attachments_attached_by_user_id_users_id_fkey" FOREIGN KEY ("attached_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_lease_replica_fkey" FOREIGN KEY ("lease_runner_replica_id") REFERENCES "runner_replicas"("id");