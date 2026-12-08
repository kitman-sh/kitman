CREATE TABLE "task_releases" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"task_id" text NOT NULL,
	"mission_id" text,
	"vision_id" text,
	"release_id" text,
	"release_run_id" text,
	"release_tag" text NOT NULL,
	"released_at" timestamp NOT NULL,
	"reverted_at" timestamp,
	"backfilled" boolean DEFAULT false NOT NULL,
	"created_at" timestamp NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX "task_releases_task_released_uidx" ON "task_releases" ("task_id") WHERE "reverted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_releases_workspace_released_idx" ON "task_releases" ("workspace_id","released_at");--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_vision_id_visions_id_fkey" FOREIGN KEY ("vision_id") REFERENCES "visions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_release_id_releases_id_fkey" FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_releases" ADD CONSTRAINT "task_releases_release_run_id_runs_id_fkey" FOREIGN KEY ("release_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
-- Backfill: a Task released now, every merged and unreverted ChangeRequest of it in a full Release of its repository, gets one row from the newest of those Releases' firsts, in the Mission it is in now.
WITH "changes" AS (
	SELECT crt."task_id", (
		SELECT r."id" FROM "release_commits" rc
		INNER JOIN "releases" r ON r."id" = rc."release_id"
		WHERE rc."revision" = cr."merge_revision" AND r."repo_binding_id" = cr."repo_binding_id" AND r."prerelease" = false
		ORDER BY r."published_at", r."id"
		LIMIT 1
	) AS "release_id"
	FROM "change_request_tasks" crt
	INNER JOIN "change_requests" cr ON cr."id" = crt."change_request_id"
	WHERE crt."unlinked_at" IS NULL AND cr."status" = 'merged' AND cr."reverted_at" IS NULL
), "released" AS (
	SELECT "task_id" FROM "changes" GROUP BY "task_id" HAVING bool_and("release_id" IS NOT NULL)
), "making" AS (
	SELECT DISTINCT ON (c."task_id") c."task_id", r."id", r."run_id", r."tag", r."published_at"
	FROM "changes" c
	INNER JOIN "released" USING ("task_id")
	INNER JOIN "releases" r ON r."id" = c."release_id"
	ORDER BY c."task_id", r."published_at" DESC, r."id" DESC
)
INSERT INTO "task_releases" ("id", "workspace_id", "task_id", "mission_id", "vision_id", "release_id", "release_run_id", "release_tag", "released_at", "backfilled", "created_at")
SELECT 'task-release-' || gen_random_uuid(), t."workspace_id", t."id", t."mission_id", m."vision_id", making."id", making."run_id", making."tag", making."published_at", true, now()
FROM "making"
INNER JOIN "tasks" t ON t."id" = making."task_id"
LEFT JOIN "missions" m ON m."id" = t."mission_id";