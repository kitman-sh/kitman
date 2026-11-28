-- The removed applySimplifiedKitTaxonomy operation stored these rows; the shipped Kit catalog replaces them.
DELETE FROM "kit_activations" WHERE "kit_source_id" LIKE 'taxonomy-%';
--> statement-breakpoint
DELETE FROM "kit_installations" WHERE "kit_source_id" LIKE 'taxonomy-%';
--> statement-breakpoint
DELETE FROM "kit_versions" WHERE "kit_source_id" LIKE 'taxonomy-%' OR "content_kit_id" LIKE 'taxonomy-%';
--> statement-breakpoint
DELETE FROM "kit_sources" WHERE "id" LIKE 'taxonomy-%';
--> statement-breakpoint
DELETE FROM "kits" WHERE "id" LIKE 'taxonomy-%';
--> statement-breakpoint
-- Shipped Kits now follow their latest version: unpin the engineering seed's installations nothing has written since.
-- The deprecation below also wrote "updated_at", hiding any user pin set before it, so those pins stay.
UPDATE "kit_installations" SET "pinned" = false, "updated_at" = now()
WHERE "id" LIKE 'installation-engineering-%' AND "scope_type" = 'workspace' AND "pinned" AND "updated_at" = "created_at";
--> statement-breakpoint
-- The taxonomy operation also deprecated the shipped Kits' sources and disabled their installations.
UPDATE "kit_installations" SET "enabled" = true, "updated_at" = now()
WHERE "kit_source_id" IN (SELECT "id" FROM "kit_sources" WHERE "id" LIKE 'source-engineering-%' AND "lifecycle_status" = 'deprecated');
--> statement-breakpoint
UPDATE "kit_sources"
SET "trust_status" = 'trusted', "review_status" = 'approved', "lifecycle_status" = 'active', "installable" = true, "updated_at" = now()
WHERE "id" LIKE 'source-engineering-%' AND "lifecycle_status" = 'deprecated';
