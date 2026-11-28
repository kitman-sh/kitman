ALTER TABLE "loop_runs"
  ADD COLUMN "resource_version" integer NOT NULL DEFAULT 1,
  ADD CONSTRAINT "loop_runs_resource_version_check" CHECK ("resource_version" > 0);

ALTER TABLE "loop_runs"
  ALTER COLUMN "resource_version" DROP DEFAULT;
