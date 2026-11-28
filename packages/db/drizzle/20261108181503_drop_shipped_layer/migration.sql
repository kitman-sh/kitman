-- The shipped layer is gone: an official Kit installs on a Workspace like any other.
DELETE FROM "kits" WHERE "workspace_id" IS NULL;--> statement-breakpoint
DELETE FROM "kit_resources" WHERE "workspace_id" IS NULL;--> statement-breakpoint
DROP INDEX "kit_resources_shipped_idx";--> statement-breakpoint
DROP INDEX "kits_shipped_name_uidx";--> statement-breakpoint
ALTER TABLE "kit_resources" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "kits" ALTER COLUMN "workspace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "kits" DROP CONSTRAINT "kits_layer_check", ADD CONSTRAINT "kits_layer_check" CHECK (("layer" = 'team') = ("team_id" IS NOT NULL) AND ("layer" = 'personal') = ("user_id" IS NOT NULL) AND ("layer" <> 'personal' OR "source" = 'npm') AND "layer" IN ('team', 'workspace', 'personal') AND "source" IN ('deploy', 'npm'));