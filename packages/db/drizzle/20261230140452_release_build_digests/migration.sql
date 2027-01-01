CREATE TABLE "release_build_digests" (
	"release_id" text,
	"platform" text,
	"digests_json" jsonb NOT NULL,
	"run_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "release_build_digests_pkey" PRIMARY KEY("release_id","platform"),
	CONSTRAINT "release_build_digests_platform_check" CHECK ("platform" IN ('linux/amd64', 'linux/arm64'))
);--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "release_build_json" jsonb;--> statement-breakpoint
CREATE INDEX "release_build_digests_run_idx" ON "release_build_digests" ("run_id");--> statement-breakpoint
ALTER TABLE "release_build_digests" ADD CONSTRAINT "release_build_digests_release_id_releases_id_fkey" FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "release_build_digests" ADD CONSTRAINT "release_build_digests_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;