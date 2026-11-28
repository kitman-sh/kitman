ALTER TABLE "runs" ADD COLUMN "paused_at" timestamp;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "paused_by_json" jsonb;--> statement-breakpoint
DROP TRIGGER "runs_program_live_status" ON runs;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER runs_program_live_status AFTER UPDATE OF status, paused_at ON public.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.kit_bundle_digest IS NOT NULL) AND ((old.status IS DISTINCT FROM new.status) OR (old.paused_at IS DISTINCT FROM new.paused_at)))) EXECUTE FUNCTION kitman_publish_program_run_change();
