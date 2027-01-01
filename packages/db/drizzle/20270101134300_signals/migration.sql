-- Append-only platform Signals (ADR-0145 / KIT-833).
--
-- Superseding linear-chain invariant:
--   1. signals_root_key_uidx enforces at most one initial row (supersedes IS NULL)
--      per (subject_kind, subject_id, name, key), making emission idempotent with ON CONFLICT DO NOTHING.
--   2. signals_supersedes_uidx enforces at most one row superseding any prior row (no branching),
--      so each (subject_kind, subject_id, name, key) forms a single linear chain with one active head.
--   Queries read ONLY active heads (NOT EXISTS (SELECT 1 FROM signals newer WHERE newer.supersedes = signals.id)).
--
-- organizations.signals_started_at:
--   PostgreSQL evaluates the volatile DEFAULT now() to this migration transaction's timestamp for every
--   existing Workspace row, enforces NOT NULL, and defaults newly created Workspaces to their creation time.
CREATE TABLE "signals" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"name" text NOT NULL,
	"value_kind" text NOT NULL,
	"value_number" double precision,
	"value_boolean" boolean,
	"value_enum" text,
	"unit" text,
	"at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"key" text NOT NULL,
	"supersedes" text,
	CONSTRAINT "signals_subject_kind_check" CHECK ("subject_kind" IN ('attempt', 'step', 'run', 'task')),
	CONSTRAINT "signals_name_check" CHECK ("name" IN ('tokens.input', 'tokens.output', 'tokens.cache', 'latency.ms', 'served', 'failed.reason', 'holds.hit', 'attempts.to_serve', 'rounds.to_green', 'ci.result', 'alignment.verdict', 'cr.merged', 'cr.reverted', 'rework')),
	CONSTRAINT "signals_value_kind_check" CHECK ("value_kind" IN ('number', 'boolean', 'enum', 'unknown')),
	CONSTRAINT "signals_value_shape_check" CHECK (("value_kind" = 'number' AND "value_number" IS NOT NULL AND "value_boolean" IS NULL AND "value_enum" IS NULL) OR ("value_kind" = 'boolean' AND "value_boolean" IS NOT NULL AND "value_number" IS NULL AND "value_enum" IS NULL) OR ("value_kind" = 'enum' AND "value_enum" IS NOT NULL AND "value_number" IS NULL AND "value_boolean" IS NULL) OR ("value_kind" = 'unknown' AND "value_number" IS NULL AND "value_boolean" IS NULL AND "value_enum" IS NULL)),
	CONSTRAINT "signals_supersedes_not_self_check" CHECK ("supersedes" IS NULL OR "supersedes" <> "id"),
	CONSTRAINT "signals_key_nonempty_check" CHECK (length(trim("key")) > 0)
);
--> statement-breakpoint
ALTER TABLE "organizations" ADD COLUMN "signals_started_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "signals_root_key_uidx" ON "signals" ("subject_kind","subject_id","name","key") WHERE "supersedes" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "signals_supersedes_uidx" ON "signals" ("supersedes") WHERE "supersedes" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "signals_workspace_name_at_idx" ON "signals" ("workspace_id","name","at","id");--> statement-breakpoint
CREATE INDEX "signals_workspace_subject_idx" ON "signals" ("workspace_id","subject_kind","subject_id","name");--> statement-breakpoint
CREATE INDEX "signals_team_name_at_idx" ON "signals" ("team_id","name","at","id") WHERE "team_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "signals" ADD CONSTRAINT "signals_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "signals" ADD CONSTRAINT "signals_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "signals" ADD CONSTRAINT "signals_supersedes_fkey" FOREIGN KEY ("supersedes") REFERENCES "signals"("id") ON DELETE RESTRICT;