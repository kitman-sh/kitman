CREATE TABLE "workspace_kit_assignments" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"kit_id" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kits" ADD COLUMN "agent_environment_json" jsonb;--> statement-breakpoint
CREATE INDEX "workspace_kit_assignments_kit_id_idx" ON "workspace_kit_assignments" ("kit_id");--> statement-breakpoint
CREATE UNIQUE INDEX "workspace_kit_assignments_workspace_kit_uidx" ON "workspace_kit_assignments" ("workspace_id","kit_id");--> statement-breakpoint
ALTER TABLE "workspace_kit_assignments" ADD CONSTRAINT "workspace_kit_assignments_kit_id_kits_id_fkey" FOREIGN KEY ("kit_id") REFERENCES "kits"("id") ON DELETE CASCADE;