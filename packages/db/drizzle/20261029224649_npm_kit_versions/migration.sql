CREATE TABLE "npm_kit_versions" (
	"name" text,
	"version" text,
	"integrity" text,
	"bundle_digest" text NOT NULL,
	"declarations_json" jsonb NOT NULL,
	"setup_digests" text[] NOT NULL,
	"protocol_version" integer NOT NULL,
	"stored_at" timestamp NOT NULL,
	CONSTRAINT "npm_kit_versions_pkey" PRIMARY KEY("name","version")
);
--> statement-breakpoint
CREATE TABLE "shipped_kits" (
	"name" text PRIMARY KEY,
	"version" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "npm_kit_versions" ADD CONSTRAINT "npm_kit_versions_bundle_digest_package_bundles_digest_fkey" FOREIGN KEY ("bundle_digest") REFERENCES "package_bundles"("digest");--> statement-breakpoint
ALTER TABLE "shipped_kits" ADD CONSTRAINT "shipped_kits_name_version_npm_kit_versions_name_version_fkey" FOREIGN KEY ("name","version") REFERENCES "npm_kit_versions"("name","version");