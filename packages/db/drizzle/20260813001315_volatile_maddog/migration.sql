ALTER TABLE "kit_sources" ADD COLUMN "resource_kind" text DEFAULT 'kit' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD COLUMN "resource_kind" text DEFAULT 'kit' NOT NULL;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD COLUMN "resource_payload_json" jsonb;--> statement-breakpoint
CREATE INDEX "kit_sources_resource_kind_idx" ON "kit_sources" ("resource_kind");--> statement-breakpoint
ALTER TABLE "kit_sources" ADD CONSTRAINT "kit_sources_resource_kind_check" CHECK ("resource_kind" IN ('kit', 'agent', 'loop'));--> statement-breakpoint
ALTER TABLE "kit_versions" ADD CONSTRAINT "kit_versions_resource_kind_check" CHECK ("resource_kind" IN ('kit', 'agent', 'loop'));--> statement-breakpoint
ALTER TABLE "kit_versions" ADD CONSTRAINT "kit_versions_resource_payload_check" CHECK (("resource_kind" = 'kit' AND "resource_payload_json" IS NULL) OR ("resource_kind" <> 'kit' AND jsonb_typeof("resource_payload_json") = 'object' AND "resource_payload_json"->>'resourceKind' = "resource_kind"));
