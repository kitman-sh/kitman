-- Loop `shepherd` of the software-engineering Kit is `conductor` (KIT-1458, ADR-0130). A Run still going keeps the
-- name: it replays the Kit bundle it started on, which only has `shepherd`.
UPDATE "loop_input_defaults" SET "loop_slug" = 'conductor' WHERE "loop_slug" = 'shepherd';--> statement-breakpoint
UPDATE "team_when_clauses" SET "loop_slug" = 'conductor' WHERE "loop_slug" = 'shepherd';--> statement-breakpoint
ALTER TABLE "schedule_versions" DISABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
UPDATE "schedule_versions" SET "loop_id" = 'conductor' WHERE "loop_id" = 'shepherd';--> statement-breakpoint
ALTER TABLE "schedule_versions" ENABLE TRIGGER schedule_versions_immutable_trg;--> statement-breakpoint
UPDATE "event_loop_starts" SET "loop_slug" = 'conductor' WHERE "loop_slug" = 'shepherd';--> statement-breakpoint
UPDATE "task_types" SET "default_loop" = 'conductor' WHERE "default_loop" = 'shepherd';--> statement-breakpoint
UPDATE "task_templates" SET "loop" = 'conductor' WHERE "loop" = 'shepherd';--> statement-breakpoint
UPDATE "runs" SET "not_resumable_reason" = 'Started as Shepherd, which is Conductor now; start it again'
WHERE "loop_id" = 'shepherd' AND "status" IN ('failed', 'canceled', 'expired') AND "not_resumable_reason" IS NULL;--> statement-breakpoint
UPDATE "runs" SET "purpose" = replace("purpose", 'pm:shepherd', 'pm:conductor')
WHERE "purpose" LIKE 'pm:shepherd%' AND "status" IN ('completed', 'failed', 'canceled', 'expired');--> statement-breakpoint
UPDATE "runs" SET "loop_id" = 'conductor'
WHERE "loop_id" = 'shepherd' AND "status" IN ('completed', 'failed', 'canceled', 'expired');
