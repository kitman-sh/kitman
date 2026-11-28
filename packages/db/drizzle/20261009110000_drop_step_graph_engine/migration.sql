ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "loop_step_attempts_step_snapshot_id_step_snapshots_id_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "loop_step_attempts_step_snapshot_id_fkey";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP CONSTRAINT IF EXISTS "step_attempts_snapshot_or_deferred_check";--> statement-breakpoint
ALTER TABLE "step_attempts" DROP COLUMN "step_snapshot_id";--> statement-breakpoint
DROP TABLE "loop_catalog_outbox";--> statement-breakpoint
DROP TABLE "loop_catalog_events";--> statement-breakpoint
DROP TABLE "loop_version_governance";--> statement-breakpoint
DROP TABLE "loop_activations";--> statement-breakpoint
DROP TABLE "loop_registrations";--> statement-breakpoint
DROP TABLE "resolved_primitive_graphs";--> statement-breakpoint
DROP TABLE "step_snapshots";--> statement-breakpoint
DROP TABLE "execution_closures";--> statement-breakpoint
DROP TABLE "resolved_run_snapshots";--> statement-breakpoint
DROP TABLE "run_links";--> statement-breakpoint
DROP TABLE "wait_resolutions";--> statement-breakpoint
DROP TABLE "waits";--> statement-breakpoint
DROP TABLE "run_results";--> statement-breakpoint
DROP TABLE IF EXISTS "loop_dispatch_waits";--> statement-breakpoint
DROP TABLE IF EXISTS "loop_dispatch_work_units";--> statement-breakpoint
DROP TABLE IF EXISTS "loop_dispatch_runs";--> statement-breakpoint
DROP TABLE IF EXISTS "trigger_dispatches";
