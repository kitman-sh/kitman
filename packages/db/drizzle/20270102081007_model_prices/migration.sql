CREATE TABLE "model_price_override_revisions" (
	"id" text PRIMARY KEY,
	"override_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"profile_id" text,
	"harness" text,
	"model" text NOT NULL,
	"input_usd_per_million" double precision,
	"output_usd_per_million" double precision,
	"cache_usd_per_million" double precision,
	"revision" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_price_override_revisions_override_revision_unique" UNIQUE("override_id","revision"),
	CONSTRAINT "model_price_override_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "model_price_override_revisions_model_nonempty_check" CHECK (length(trim("model")) > 0),
	CONSTRAINT "model_price_override_revisions_harness_nonempty_check" CHECK ("harness" IS NULL OR length(trim("harness")) > 0),
	CONSTRAINT "model_price_override_revisions_prices_non_negative_check" CHECK (("input_usd_per_million" IS NULL OR ("input_usd_per_million" >= 0 AND "input_usd_per_million" < 'Infinity'::double precision)) AND ("output_usd_per_million" IS NULL OR ("output_usd_per_million" >= 0 AND "output_usd_per_million" < 'Infinity'::double precision)) AND ("cache_usd_per_million" IS NULL OR ("cache_usd_per_million" >= 0 AND "cache_usd_per_million" < 'Infinity'::double precision)))
);
--> statement-breakpoint
CREATE TABLE "model_price_overrides" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"profile_id" text,
	"harness" text,
	"model" text NOT NULL,
	"input_usd_per_million" double precision,
	"output_usd_per_million" double precision,
	"cache_usd_per_million" double precision,
	"revision" integer NOT NULL,
	"current_revision_id" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_price_overrides_scope_key_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","team_id","model","harness","profile_id"),
	CONSTRAINT "model_price_overrides_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "model_price_overrides_model_nonempty_check" CHECK (length(trim("model")) > 0),
	CONSTRAINT "model_price_overrides_harness_nonempty_check" CHECK ("harness" IS NULL OR length(trim("harness")) > 0),
	CONSTRAINT "model_price_overrides_prices_non_negative_check" CHECK (("input_usd_per_million" IS NULL OR ("input_usd_per_million" >= 0 AND "input_usd_per_million" < 'Infinity'::double precision)) AND ("output_usd_per_million" IS NULL OR ("output_usd_per_million" >= 0 AND "output_usd_per_million" < 'Infinity'::double precision)) AND ("cache_usd_per_million" IS NULL OR ("cache_usd_per_million" >= 0 AND "cache_usd_per_million" < 'Infinity'::double precision)))
);
--> statement-breakpoint
CREATE INDEX "model_price_override_revisions_workspace_model_idx" ON "model_price_override_revisions" ("workspace_id","model","team_id","profile_id","revision");--> statement-breakpoint
CREATE INDEX "model_price_overrides_workspace_model_idx" ON "model_price_overrides" ("workspace_id","model");--> statement-breakpoint
CREATE INDEX "model_price_overrides_workspace_profile_idx" ON "model_price_overrides" ("workspace_id","profile_id") WHERE "profile_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "model_price_override_revisions" ADD CONSTRAINT "model_price_override_revisions_cH9gnn25IP60_fkey" FOREIGN KEY ("override_id") REFERENCES "model_price_overrides"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_override_revisions" ADD CONSTRAINT "model_price_override_revisions_aG1LMWTZ5yvA_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_override_revisions" ADD CONSTRAINT "model_price_override_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_override_revisions" ADD CONSTRAINT "model_price_override_revisions_z7Ogl9ptUgmA_fkey" FOREIGN KEY ("profile_id") REFERENCES "model_profiles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_override_revisions" ADD CONSTRAINT "model_price_override_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_overrides" ADD CONSTRAINT "model_price_overrides_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_overrides" ADD CONSTRAINT "model_price_overrides_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_overrides" ADD CONSTRAINT "model_price_overrides_profile_id_model_profiles_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "model_profiles"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "model_price_overrides" ADD CONSTRAINT "model_price_overrides_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "signals" DROP CONSTRAINT "signals_name_check", ADD CONSTRAINT "signals_name_check" CHECK ("name" IN ('tokens.input', 'tokens.output', 'tokens.cache', 'price.usd', 'latency.ms', 'served', 'failed.reason', 'holds.hit', 'finding.fate', 'finding.raised', 'attempts.to_serve', 'rounds.to_green', 'ci.result', 'alignment.verdict', 'cr.merged', 'cr.reverted', 'rework', 'classifier.agreement', 'similar.click', 'similar.suggestion_decision'));