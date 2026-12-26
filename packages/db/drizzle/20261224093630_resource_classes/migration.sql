ALTER TABLE "runner_replicas" ADD COLUMN "compute_claim_turn" text DEFAULT 'overdue' NOT NULL;--> statement-breakpoint
ALTER TABLE "work_units" ADD COLUMN "resource_class" text DEFAULT 'io' NOT NULL;--> statement-breakpoint
-- A Verification runs checks, a benchmark, a deploy or a command unless it only reads git; an isolated one runs alone.
UPDATE "work_units" SET "resource_class" = CASE
	WHEN "run_verifications"."request_json"->>'isolated' = 'true' THEN 'exclusive'
	ELSE 'compute' END
FROM "run_verifications"
WHERE "run_verifications"."id" = "work_units"."id" AND "work_units"."kind" = 'verification'
	AND "run_verifications"."resolve_json" IS NULL
	AND "run_verifications"."versions_json" IS NULL
	AND "run_verifications"."compare_json" IS NULL;--> statement-breakpoint
UPDATE "run_verifications" SET "request_json" = "request_json" - 'isolated' WHERE "request_json" ? 'isolated';--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_resource_class_check" CHECK ("resource_class" IN ('io', 'compute', 'exclusive'));--> statement-breakpoint
-- Only settings someone set are stored: a setting left at its default stays unset, which is now `auto`.
UPDATE "runners" SET "settings_json" = ("settings_json" - 'concurrency' - 'verificationConcurrency')
	|| CASE WHEN jsonb_typeof("settings_json"->'concurrency') = 'number'
		THEN jsonb_build_object('ioConcurrency', greatest(("settings_json"->>'concurrency')::numeric, 8)) ELSE '{}'::jsonb END
	|| CASE WHEN "settings_json" ? 'verificationConcurrency'
		THEN jsonb_build_object('computeConcurrency', "settings_json"->'verificationConcurrency') ELSE '{}'::jsonb END
WHERE "settings_json" ?| ARRAY['concurrency', 'verificationConcurrency'];--> statement-breakpoint
-- What a Runner applies and offers is reported again by the version that knows the two pools.
UPDATE "runners" SET "applied_settings_json" = "applied_settings_json" - 'concurrency' - 'verificationConcurrency'
WHERE "applied_settings_json" ?| ARRAY['concurrency', 'verificationConcurrency'];--> statement-breakpoint
UPDATE "runners" SET "capabilities_json" = "capabilities_json" #- '{resourceLimits,maxConcurrentRuns}' #- '{readsAutoSettings}'
WHERE "capabilities_json"->'resourceLimits' ? 'maxConcurrentRuns' OR "capabilities_json" ? 'readsAutoSettings';--> statement-breakpoint
UPDATE "runner_replicas" SET "capacity_json" = "capacity_json" - 'maxConcurrentRuns' WHERE "capacity_json" ? 'maxConcurrentRuns';--> statement-breakpoint
UPDATE "audit_events" SET "metadata_json" = jsonb_set("metadata_json", '{setting}', CASE "metadata_json"->>'setting'
	WHEN 'concurrency' THEN '"ioConcurrency"'::jsonb ELSE '"computeConcurrency"'::jsonb END)
WHERE "action" = 'runner_setting_changed' AND "metadata_json"->>'setting' IN ('concurrency', 'verificationConcurrency');
