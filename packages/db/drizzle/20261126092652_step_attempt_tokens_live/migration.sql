-- A retry used to start with a copy of the tokens of the attempt it retried. Its leases continue that attempt's fencing
-- tokens, so a report under one of those is only the copy. Whether a retry that reported itself began with a copy, and
-- how large, is not recorded, so it keeps its count.
UPDATE "step_attempts" AS "retry" SET
  "tokens_reported" = NULL,
  "input_tokens" = NULL,
  "output_tokens" = NULL,
  "cached_tokens" = NULL,
  "tokens_lease" = NULL
FROM "work_units" AS "retried"
WHERE "retried"."id" = "retry"."retry_of_attempt_id"
  AND "retry"."tokens_lease"::bigint <= "retried"."fencing_token"::bigint;--> statement-breakpoint
-- The Run overview refreshes on a claim, on a late usage or model report, and once its Harness is seen to start.
DROP TRIGGER "step_attempts_program_live_update" ON step_attempts;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER step_attempts_program_live_update AFTER UPDATE OF status, submitted_output_json, started_at, tokens_reported, input_tokens, output_tokens, cached_tokens, launch_json ON public.step_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (((new.deferred_name IS NOT NULL) AND ((old.status IS DISTINCT FROM new.status) OR (old.submitted_output_json IS DISTINCT FROM new.submitted_output_json) OR (old.started_at IS DISTINCT FROM new.started_at) OR (old.tokens_reported IS DISTINCT FROM new.tokens_reported) OR (old.input_tokens IS DISTINCT FROM new.input_tokens) OR (old.output_tokens IS DISTINCT FROM new.output_tokens) OR (old.cached_tokens IS DISTINCT FROM new.cached_tokens) OR ((old.launch_json ->> 'ranModel') IS DISTINCT FROM (new.launch_json ->> 'ranModel')) OR ((old.launch_json ? 'harnessRan') IS DISTINCT FROM (new.launch_json ? 'harnessRan'))))) EXECUTE FUNCTION kitman_publish_program_run_change();