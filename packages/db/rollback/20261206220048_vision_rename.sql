-- Rolls back 20261206220048_vision_rename: Visions become Initiatives again, and each Project's Vision and removed Vision links become its Initiative links.
-- Run it in one transaction that stops on the first error: psql -v ON_ERROR_STOP=1 --single-transaction -f <this file>.
-- The Vision's own link time was not kept, so its link is dated just before the Project's earliest removed link: applying the migration again keeps the same Vision.
-- Applying the migration again cannot restore removed links exactly: one to the Project's own Vision is lost, the others are dated to that run,
-- and a Project that serves no Vision but has removed links, such as one whose Vision was unlinked or deleted after the cutover, gets the earliest as its Vision.
-- To restore them, stop every writer before the snapshot and keep them stopped until the cleanup ends: the procedure overwrites Project and link writes made in between.
-- Run the snapshot and the cleanup each with psql -v ON_ERROR_STOP=1, and the rollback only once the snapshot succeeded.
-- Snapshot, before the rollback:
--   BEGIN;
--   CREATE TABLE "kept_removed_links" AS SELECT * FROM "removed_vision_links";
--   CREATE TABLE "kept_unassigned" AS SELECT "id" FROM "projects" WHERE "vision_id" IS NULL AND "id" IN (SELECT "project_id" FROM "removed_vision_links");
--   COMMIT;
-- Cleanup, after applying the migration again:
--   BEGIN;
--   UPDATE "projects" SET "vision_id" = NULL WHERE "id" IN (SELECT "id" FROM "kept_unassigned");
--   INSERT INTO "removed_vision_links" SELECT "k".* FROM "kept_removed_links" "k" JOIN "projects" "p" ON "p"."id" = "k"."project_id" JOIN "visions" "v" ON "v"."id" = "k"."vision_id"
--     ON CONFLICT ("project_id", "vision_id") DO UPDATE SET "linked_at" = "excluded"."linked_at", "removed_at" = "excluded"."removed_at";
--   DROP TABLE "kept_removed_links", "kept_unassigned";
--   COMMIT;
CREATE TABLE "initiative_projects" (
	"initiative_id" text NOT NULL,
	"project_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "initiative_projects_pkey" PRIMARY KEY("initiative_id","project_id"),
	CONSTRAINT "initiative_projects_initiative_id_initiatives_id_fkey" FOREIGN KEY ("initiative_id") REFERENCES "visions"("id") ON DELETE CASCADE,
	CONSTRAINT "initiative_projects_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX "initiative_projects_project_idx" ON "initiative_projects" ("project_id");--> statement-breakpoint
INSERT INTO "initiative_projects" ("initiative_id", "project_id", "created_at")
SELECT "vision_id", "id", LEAST("updated_at", (SELECT min("linked_at") FROM "removed_vision_links" WHERE "project_id" = "projects"."id") - interval '1 microsecond')
FROM "projects" WHERE "vision_id" IS NOT NULL;--> statement-breakpoint
INSERT INTO "initiative_projects" ("initiative_id", "project_id", "created_at")
SELECT "vision_id", "project_id", "linked_at" FROM "removed_vision_links" ON CONFLICT DO NOTHING;--> statement-breakpoint
UPDATE "audit_events" SET "action" = 'initiative.' || substring("action" from 8), "entity_type" = 'initiative' WHERE "entity_type" = 'vision';--> statement-breakpoint
UPDATE "live_events" SET
	"data_json" = CASE WHEN "data_json" ->> 'resource' = 'visions' THEN jsonb_set("data_json", '{resource}', '"initiatives"') ELSE "data_json" END,
	"source" = regexp_replace("source", '/visions$', '/initiatives'),
	"subject" = regexp_replace("subject", ':visions$', ':initiatives'),
	"invalidation_keys" = CASE WHEN jsonb_typeof("invalidation_keys") = 'array' THEN (
		SELECT coalesce(jsonb_agg(regexp_replace("key", '^(workspace:.*):visions$', '\1:initiatives') ORDER BY "position"), '[]'::jsonb)
		FROM jsonb_array_elements_text("invalidation_keys") WITH ORDINALITY AS "keys"("key", "position")
	) ELSE "invalidation_keys" END
WHERE "data_json" ->> 'resource' = 'visions' OR "source" LIKE '%/visions' OR "subject" LIKE '%:visions'
	OR "invalidation_keys"::text LIKE '%:visions"%';--> statement-breakpoint
DROP TABLE "removed_vision_links";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "vision_id";--> statement-breakpoint
ALTER INDEX "visions_workspace_idx" RENAME TO "initiatives_workspace_idx";--> statement-breakpoint
ALTER INDEX "vision_members_user_idx" RENAME TO "initiative_members_user_idx";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "visions_status_check" TO "initiatives_status_check";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "visions_name_check" TO "initiatives_name_check";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "vision_members_user_id_users_id_fkey" TO "initiative_members_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "vision_members_vision_id_visions_id_fkey" TO "initiative_members_initiative_id_initiatives_id_fkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "vision_members_pkey" TO "initiative_members_pkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "visions_owner_id_users_id_fkey" TO "initiatives_owner_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "visions_workspace_id_organizations_id_fkey" TO "initiatives_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "visions_pkey" TO "initiatives_pkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME COLUMN "vision_id" TO "initiative_id";--> statement-breakpoint
ALTER TABLE "visions" RENAME TO "initiatives";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME TO "initiative_members";--> statement-breakpoint
DO $$ BEGIN
	IF to_regclass('drizzle.__drizzle_migrations') IS NOT NULL THEN
		DELETE FROM "drizzle"."__drizzle_migrations" WHERE "name" = '20261206220048_vision_rename';
	END IF;
END $$;--> statement-breakpoint
