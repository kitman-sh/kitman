-- A live event takes the commit lock that orders cursors, so a trigger that wrote one mid-transaction held it,
-- and every other live writer waited, through the rest of the transaction. Deferred to commit, it holds it only to commit.
DROP TRIGGER "notifications_live_insert" ON notifications;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER notifications_live_insert AFTER INSERT ON public.notifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_notification();--> statement-breakpoint
DROP TRIGGER "notifications_live_update" ON notifications;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER notifications_live_update AFTER UPDATE ON public.notifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.* IS DISTINCT FROM new.*)) EXECUTE FUNCTION kitman_publish_notification();--> statement-breakpoint
DROP TRIGGER "questions_program_live_insert" ON questions;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER questions_program_live_insert AFTER INSERT ON public.questions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.deferred_name IS NOT NULL)) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "questions_program_live_status" ON questions;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER questions_program_live_status AFTER UPDATE OF status ON public.questions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.deferred_name IS NOT NULL) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_artifacts_program_live" ON run_artifacts;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_artifacts_program_live AFTER INSERT ON public.run_artifacts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_closures_program_live" ON run_closures;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_closures_program_live AFTER INSERT ON public.run_closures DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_journal_activities_program_live" ON run_journal_activities;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_journal_activities_program_live AFTER INSERT ON public.run_journal_activities DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_journal_deferreds_program_live" ON run_journal_deferreds;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_journal_deferreds_program_live AFTER INSERT ON public.run_journal_deferreds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "runs_program_live_insert" ON runs;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER runs_program_live_insert AFTER INSERT ON public.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.package_bundle_digest IS NOT NULL)) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "runs_program_live_status" ON runs;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER runs_program_live_status AFTER UPDATE OF status ON public.runs DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.package_bundle_digest IS NOT NULL) AND (old.status IS DISTINCT FROM new.status))) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_verifications_program_live_insert" ON run_verifications;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_verifications_program_live_insert AFTER INSERT ON public.run_verifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "run_verifications_program_live_status" ON run_verifications;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER run_verifications_program_live_status AFTER UPDATE OF status ON public.run_verifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "step_attempts_program_live_insert" ON step_attempts;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER step_attempts_program_live_insert AFTER INSERT ON public.step_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.deferred_name IS NOT NULL)) EXECUTE FUNCTION kitman_publish_program_run_change();--> statement-breakpoint
DROP TRIGGER "step_attempts_program_live_update" ON step_attempts;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER step_attempts_program_live_update AFTER UPDATE OF status, submitted_output_json ON public.step_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.deferred_name IS NOT NULL) AND ((old.status IS DISTINCT FROM new.status) OR (old.submitted_output_json IS DISTINCT FROM new.submitted_output_json)))) EXECUTE FUNCTION kitman_publish_program_run_change();
