ALTER TABLE "work_units" ADD COLUMN "unrecorded_leases" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Run whose program died no longer keeps its merge turn, so the turns such Runs kept until now are free too.
DELETE FROM "resource_claims" WHERE "kept_at" IS NOT NULL AND "resource" LIKE 'merge:%';
