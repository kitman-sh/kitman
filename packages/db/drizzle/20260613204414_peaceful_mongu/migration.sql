CREATE TABLE "kit_installations" (
	"id" text PRIMARY KEY,
	"kit_source_id" text NOT NULL,
	"kit_version_id" text,
	"scope_type" text NOT NULL,
	"scope_id" text NOT NULL,
	"pinned" boolean DEFAULT true NOT NULL,
	"trust_status" text DEFAULT 'unreviewed' NOT NULL,
	"review_status" text DEFAULT 'pending' NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kit_sources" (
	"id" text PRIMARY KEY,
	"workspace_id" text,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"summary" text NOT NULL,
	"publisher_json" jsonb NOT NULL,
	"source_type" text NOT NULL,
	"provenance_json" jsonb NOT NULL,
	"tags_json" jsonb DEFAULT '[]' NOT NULL,
	"compatible_harnesses_json" jsonb DEFAULT '[]' NOT NULL,
	"capability_summaries_json" jsonb DEFAULT '[]' NOT NULL,
	"trust_status" text DEFAULT 'unreviewed' NOT NULL,
	"review_status" text DEFAULT 'pending' NOT NULL,
	"installable" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "kit_versions" (
	"id" text PRIMARY KEY,
	"kit_source_id" text NOT NULL,
	"version" text NOT NULL,
	"provenance_json" jsonb NOT NULL,
	"content_kit_id" text,
	"trust_status" text DEFAULT 'unreviewed' NOT NULL,
	"review_status" text DEFAULT 'pending' NOT NULL,
	"published_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "kit_installations_kit_source_id_idx" ON "kit_installations" ("kit_source_id");--> statement-breakpoint
CREATE INDEX "kit_installations_scope_idx" ON "kit_installations" ("scope_type","scope_id");--> statement-breakpoint
CREATE UNIQUE INDEX "kit_installations_scope_source_uidx" ON "kit_installations" ("scope_type","scope_id","kit_source_id");--> statement-breakpoint
CREATE INDEX "kit_sources_workspace_id_idx" ON "kit_sources" ("workspace_id");--> statement-breakpoint
CREATE INDEX "kit_sources_source_type_idx" ON "kit_sources" ("source_type");--> statement-breakpoint
CREATE INDEX "kit_sources_trust_status_idx" ON "kit_sources" ("trust_status");--> statement-breakpoint
CREATE UNIQUE INDEX "kit_sources_workspace_slug_uidx" ON "kit_sources" ("workspace_id","slug");--> statement-breakpoint
CREATE UNIQUE INDEX "kit_sources_global_slug_uidx" ON "kit_sources" ("slug") WHERE "workspace_id" IS NULL;--> statement-breakpoint
ALTER TABLE "kit_sources" ADD CONSTRAINT "kit_sources_source_type_provenance_check" CHECK (jsonb_typeof("provenance_json") = 'object' AND "provenance_json" ? 'sourceType' AND jsonb_typeof("provenance_json"->'sourceType') = 'string' AND "provenance_json"->>'sourceType' = "source_type");--> statement-breakpoint
CREATE INDEX "kit_versions_kit_source_id_idx" ON "kit_versions" ("kit_source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "kit_versions_source_version_uidx" ON "kit_versions" ("kit_source_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "kit_versions_id_source_uidx" ON "kit_versions" ("id","kit_source_id");--> statement-breakpoint
ALTER TABLE "kit_installations" ADD CONSTRAINT "kit_installations_kit_source_id_kit_sources_id_fkey" FOREIGN KEY ("kit_source_id") REFERENCES "kit_sources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kit_installations" ADD CONSTRAINT "kit_installations_version_source_fkey" FOREIGN KEY ("kit_version_id","kit_source_id") REFERENCES "kit_versions"("id","kit_source_id");--> statement-breakpoint
ALTER TABLE "kit_installations" ADD CONSTRAINT "kit_installations_pinned_version_check" CHECK ("pinned" = false OR "kit_version_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "kit_versions" ADD CONSTRAINT "kit_versions_kit_source_id_kit_sources_id_fkey" FOREIGN KEY ("kit_source_id") REFERENCES "kit_sources"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "kit_versions" ADD CONSTRAINT "kit_versions_content_kit_id_kits_id_fkey" FOREIGN KEY ("content_kit_id") REFERENCES "kits"("id") ON DELETE SET NULL;
