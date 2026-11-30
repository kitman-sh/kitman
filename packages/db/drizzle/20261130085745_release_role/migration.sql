-- Runs admitted before Loops declared roles: Kitman's Release is the release role.
UPDATE "runs" SET "role" = 'release' WHERE "loop_id" = 'release' AND "role" IS NULL;
