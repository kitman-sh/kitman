UPDATE "notifications" SET "resolved_at" = now() AT TIME ZONE 'UTC'
WHERE "kind" = 'runner_problem' AND "resolved_at" IS NULL
	AND split_part("cause", ':', 1) IN ('host_overloaded', 'memory_pressure');
