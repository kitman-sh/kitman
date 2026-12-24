CREATE TABLE "release_drain_merges" (
	"change_request_id" text PRIMARY KEY,
	"repo_binding_id" text NOT NULL,
	"due_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "drain_max_wait_minutes" integer;--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD COLUMN "drain_max_wait_minutes" integer;--> statement-breakpoint
ALTER TABLE "workspace_release_settings" ADD COLUMN "drain_max_wait_minutes" integer;--> statement-breakpoint
CREATE INDEX "release_drain_merges_repository_idx" ON "release_drain_merges" ("repo_binding_id","due_at");--> statement-breakpoint
ALTER TABLE "release_drain_merges" ADD CONSTRAINT "release_drain_merges_change_request_id_change_requests_id_fkey" FOREIGN KEY ("change_request_id") REFERENCES "change_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "release_drain_merges" ADD CONSTRAINT "release_drain_merges_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_drain_max_wait_check" CHECK ("drain_max_wait_minutes" BETWEEN 1 AND 10080);--> statement-breakpoint
ALTER TABLE "team_delivery_settings" ADD CONSTRAINT "team_delivery_settings_drain_max_wait_check" CHECK ("drain_max_wait_minutes" BETWEEN 1 AND 10080);--> statement-breakpoint
ALTER TABLE "workspace_release_settings" ADD CONSTRAINT "workspace_release_settings_drain_max_wait_check" CHECK ("drain_max_wait_minutes" BETWEEN 1 AND 10080);--> statement-breakpoint
ALTER TABLE "missions" DROP CONSTRAINT "missions_release_trigger_check", ADD CONSTRAINT "missions_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'drain', 'manual'));--> statement-breakpoint
ALTER TABLE "team_delivery_settings" DROP CONSTRAINT "team_delivery_settings_release_trigger_check", ADD CONSTRAINT "team_delivery_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'drain', 'manual'));--> statement-breakpoint
ALTER TABLE "workspace_release_settings" DROP CONSTRAINT "workspace_release_settings_release_trigger_check", ADD CONSTRAINT "workspace_release_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'mission', 'drain', 'manual'));