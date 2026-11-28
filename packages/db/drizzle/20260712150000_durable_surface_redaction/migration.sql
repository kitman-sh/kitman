CREATE TABLE IF NOT EXISTS "redaction_findings" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "surface_kind" text NOT NULL,
  "surface_id" text NOT NULL,
  "finding_json" jsonb NOT NULL,
  "scanner_version" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "redaction_findings_workspace_created_idx" ON "redaction_findings" USING btree ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "redaction_findings_surface_idx" ON "redaction_findings" USING btree ("workspace_id", "surface_kind", "surface_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "redaction_waivers" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "finding_id" text NOT NULL,
  "waiver_json" jsonb NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "redaction_waivers_finding_id_fkey" FOREIGN KEY ("finding_id") REFERENCES "redaction_findings"("id") ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "redaction_waivers_workspace_created_idx" ON "redaction_waivers" USING btree ("workspace_id", "created_at", "id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "redaction_waivers_finding_idx" ON "redaction_waivers" USING btree ("finding_id", "created_at", "id");
