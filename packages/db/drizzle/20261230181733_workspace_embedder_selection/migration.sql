CREATE TABLE "embedders" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"space_key" text NOT NULL,
	"model" text NOT NULL,
	"revision" text NOT NULL,
	"dimensions" integer NOT NULL,
	"state" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "embedders_state_check" CHECK ("state" IN ('backfilling', 'active', 'retired')),
	CONSTRAINT "embedders_dimensions_check" CHECK ("dimensions" BETWEEN 1 AND 4000)
);
--> statement-breakpoint
CREATE TABLE "workspace_embedder_selection" (
	"workspace_id" text PRIMARY KEY,
	"embedder_id" text,
	"saved_by" text NOT NULL,
	"saved_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX "embedders_workspace_id_idx" ON "embedders" ("workspace_id");--> statement-breakpoint
CREATE INDEX "embedders_workspace_space_key_idx" ON "embedders" ("workspace_id","space_key");--> statement-breakpoint
ALTER TABLE "embedders" ADD CONSTRAINT "embedders_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_embedder_selection" ADD CONSTRAINT "workspace_embedder_selection_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workspace_embedder_selection" ADD CONSTRAINT "workspace_embedder_selection_embedder_id_embedders_id_fkey" FOREIGN KEY ("embedder_id") REFERENCES "embedders"("id") ON DELETE SET NULL;