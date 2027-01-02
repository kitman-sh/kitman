CREATE TABLE "budget_revisions" (
	"id" text PRIMARY KEY,
	"budget_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"revision" integer NOT NULL,
	"action" text NOT NULL,
	"amount_usd" double precision NOT NULL,
	"period" text NOT NULL,
	"match_json" jsonb,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "budget_revisions_budget_revision_unique" UNIQUE("budget_id","revision"),
	CONSTRAINT "budget_revisions_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "budget_revisions_action_check" CHECK ("action" IN ('created', 'updated', 'deleted')),
	CONSTRAINT "budget_revisions_amount_usd_positive_check" CHECK ("amount_usd" > 0 AND "amount_usd" < 'Infinity'::double precision),
	CONSTRAINT "budget_revisions_period_check" CHECK ("period" IN ('day', 'week', 'month')),
	CONSTRAINT "budget_revisions_match_object_check" CHECK ("match_json" IS NULL OR jsonb_typeof("match_json") = 'object')
);
--> statement-breakpoint
CREATE TABLE "budgets" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"name" text NOT NULL,
	"amount_usd" double precision NOT NULL,
	"period" text NOT NULL,
	"match_json" jsonb,
	"revision" integer NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "budgets_owner_name_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","team_id","name"),
	CONSTRAINT "budgets_revision_check" CHECK ("revision" >= 1),
	CONSTRAINT "budgets_amount_usd_positive_check" CHECK ("amount_usd" > 0 AND "amount_usd" < 'Infinity'::double precision),
	CONSTRAINT "budgets_period_check" CHECK ("period" IN ('day', 'week', 'month')),
	CONSTRAINT "budgets_name_slug_check" CHECK ("name" ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'),
	CONSTRAINT "budgets_match_object_check" CHECK ("match_json" IS NULL OR jsonb_typeof("match_json") = 'object')
);
--> statement-breakpoint
CREATE INDEX "budget_revisions_owner_name_idx" ON "budget_revisions" ("workspace_id","team_id","name","revision");--> statement-breakpoint
CREATE INDEX "budgets_workspace_team_idx" ON "budgets" ("workspace_id","team_id");--> statement-breakpoint
ALTER TABLE "budget_revisions" ADD CONSTRAINT "budget_revisions_budget_id_budgets_id_fkey" FOREIGN KEY ("budget_id") REFERENCES "budgets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budget_revisions" ADD CONSTRAINT "budget_revisions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budget_revisions" ADD CONSTRAINT "budget_revisions_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budget_revisions" ADD CONSTRAINT "budget_revisions_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "budgets" ADD CONSTRAINT "budgets_team_workspace_fkey" FOREIGN KEY ("team_id","workspace_id") REFERENCES "teams"("id","organization_id") ON DELETE CASCADE;