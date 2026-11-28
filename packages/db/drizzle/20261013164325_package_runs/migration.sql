ALTER TABLE "runs" ADD COLUMN "package_version_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "package_bundle_digest" text;--> statement-breakpoint
ALTER TABLE "package_versions" ADD COLUMN "deployed_for_user_id" text;--> statement-breakpoint
UPDATE "package_versions" SET "deployed_for_user_id" = "deployed_by_actor_id";--> statement-breakpoint
ALTER TABLE "package_versions" ALTER COLUMN "deployed_for_user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_package_bundle_digest_package_bundles_digest_fkey" FOREIGN KEY ("package_bundle_digest") REFERENCES "package_bundles"("digest") ON DELETE RESTRICT;