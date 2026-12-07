CREATE TABLE "removed_vision_links" (
	"project_id" text,
	"vision_id" text,
	"linked_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "removed_vision_links_pkey" PRIMARY KEY("project_id","vision_id")
);--> statement-breakpoint
ALTER TABLE "initiative_members" RENAME TO "vision_members";--> statement-breakpoint
ALTER TABLE "initiatives" RENAME TO "visions";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME COLUMN "initiative_id" TO "vision_id";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "initiatives_pkey" TO "visions_pkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "initiatives_workspace_id_organizations_id_fkey" TO "visions_workspace_id_organizations_id_fkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "initiatives_owner_id_users_id_fkey" TO "visions_owner_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "initiative_members_pkey" TO "vision_members_pkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "initiative_members_initiative_id_initiatives_id_fkey" TO "vision_members_vision_id_visions_id_fkey";--> statement-breakpoint
ALTER TABLE "vision_members" RENAME CONSTRAINT "initiative_members_user_id_users_id_fkey" TO "vision_members_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "initiatives_name_check" TO "visions_name_check";--> statement-breakpoint
ALTER TABLE "visions" RENAME CONSTRAINT "initiatives_status_check" TO "visions_status_check";--> statement-breakpoint
ALTER INDEX "initiative_members_user_idx" RENAME TO "vision_members_user_idx";--> statement-breakpoint
ALTER INDEX "initiatives_workspace_idx" RENAME TO "visions_workspace_idx";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "vision_id" text;--> statement-breakpoint
CREATE INDEX "projects_vision_idx" ON "projects" ("vision_id");--> statement-breakpoint
CREATE INDEX "removed_vision_links_vision_idx" ON "removed_vision_links" ("vision_id");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_vision_id_visions_id_fkey" FOREIGN KEY ("vision_id") REFERENCES "visions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "removed_vision_links" ADD CONSTRAINT "removed_vision_links_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "removed_vision_links" ADD CONSTRAINT "removed_vision_links_vision_id_visions_id_fkey" FOREIGN KEY ("vision_id") REFERENCES "visions"("id") ON DELETE CASCADE;--> statement-breakpoint
WITH "ranked" AS (
	SELECT "project_id", "initiative_id", row_number() OVER (PARTITION BY "project_id" ORDER BY "created_at", "initiative_id") AS "position"
	FROM "initiative_projects"
)
UPDATE "projects" SET "vision_id" = "ranked"."initiative_id" FROM "ranked" WHERE "ranked"."project_id" = "projects"."id" AND "ranked"."position" = 1;--> statement-breakpoint
INSERT INTO "removed_vision_links" ("project_id", "vision_id", "linked_at", "removed_at")
SELECT "project_id", "initiative_id", "created_at", now() FROM (
	SELECT "project_id", "initiative_id", "created_at", row_number() OVER (PARTITION BY "project_id" ORDER BY "created_at", "initiative_id") AS "position"
	FROM "initiative_projects"
) AS "ranked" WHERE "position" > 1;--> statement-breakpoint
UPDATE "audit_events" SET "action" = 'vision.' || substring("action" from 12), "entity_type" = 'vision' WHERE "entity_type" = 'initiative';--> statement-breakpoint
UPDATE "live_events" SET
	"data_json" = CASE WHEN "data_json" ->> 'resource' = 'initiatives' THEN jsonb_set("data_json", '{resource}', '"visions"') ELSE "data_json" END,
	"source" = regexp_replace("source", '/initiatives$', '/visions'),
	"subject" = regexp_replace("subject", ':initiatives$', ':visions'),
	"invalidation_keys" = CASE WHEN jsonb_typeof("invalidation_keys") = 'array' THEN (
		SELECT coalesce(jsonb_agg(regexp_replace("key", '^(workspace:.*):initiatives$', '\1:visions') ORDER BY "position"), '[]'::jsonb)
		FROM jsonb_array_elements_text("invalidation_keys") WITH ORDINALITY AS "keys"("key", "position")
	) ELSE "invalidation_keys" END
WHERE "data_json" ->> 'resource' = 'initiatives' OR "source" LIKE '%/initiatives' OR "subject" LIKE '%:initiatives'
	OR "invalidation_keys"::text LIKE '%:initiatives"%';--> statement-breakpoint
DROP TABLE "initiative_projects";