CREATE INDEX IF NOT EXISTS "loops_project_workspace_idx" ON "loops" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_versions_project_workspace_idx" ON "loop_versions" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "step_snapshots_project_workspace_idx" ON "step_snapshots" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "resolved_primitive_graphs_project_workspace_idx" ON "resolved_primitive_graphs" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_project_workspace_idx" ON "loop_registrations" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_registrations_supersedes_idx" ON "loop_registrations" ("supersedes_registration_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_aliases_project_workspace_idx" ON "loop_version_aliases" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_activations_project_workspace_idx" ON "loop_activations" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_activations_from_version_idx" ON "loop_activations" ("from_version_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_governance_project_workspace_idx" ON "loop_version_governance" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_version_governance_revert_idx" ON "loop_version_governance" ("revert_of_governance_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_events_project_workspace_idx" ON "loop_catalog_events" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_outbox_project_workspace_idx" ON "loop_catalog_outbox" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_catalog_outbox_event_idx" ON "loop_catalog_outbox" ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_bundle_artifacts_project_workspace_idx" ON "loop_bundle_artifacts" ("project_id", "workspace_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_bundle_artifacts_loop_id_idx" ON "loop_bundle_artifacts" ("loop_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "loop_bundle_artifacts_parent_artifact_idx" ON "loop_bundle_artifacts" ("parent_artifact_id");--> statement-breakpoint

ALTER TABLE "loop_versions"
  ADD CONSTRAINT "loop_versions_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "step_snapshots"
  ADD CONSTRAINT "step_snapshots_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "resolved_primitive_graphs"
  ADD CONSTRAINT "resolved_primitive_graphs_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_registrations"
  ADD CONSTRAINT "loop_registrations_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_version_aliases"
  ADD CONSTRAINT "loop_version_aliases_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_activations"
  ADD CONSTRAINT "loop_activations_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_version_governance"
  ADD CONSTRAINT "loop_version_governance_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_catalog_events"
  ADD CONSTRAINT "loop_catalog_events_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_catalog_outbox"
  ADD CONSTRAINT "loop_catalog_outbox_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "loop_bundle_artifacts"
  ADD CONSTRAINT "loop_bundle_artifacts_project_workspace_fkey"
  FOREIGN KEY ("project_id", "workspace_id") REFERENCES "projects"("id", "workspace_id") ON DELETE RESTRICT;
