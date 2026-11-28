-- step_attempts_work_signal fires on every insert and status change too, so this one only doubled each wake.
DROP TRIGGER "step_attempts_work_signal_notify" ON "step_attempts";--> statement-breakpoint
DROP FUNCTION "kitman_notify_waiting_step_attempt"();
