CREATE TABLE "deploys" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"repo_binding_id" text NOT NULL,
	"target" text NOT NULL,
	"tag" text NOT NULL,
	"revision" text,
	"status" text NOT NULL,
	"detail" text,
	"source" text NOT NULL,
	"run_id" text,
	"event_id" text,
	"source_key" text NOT NULL,
	"deployed_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deploys_source_check" CHECK ("source" IN ('run', 'event')),
	CONSTRAINT "deploys_status_check" CHECK ("status" IN ('deployed', 'failed', 'rolled_back', 'rollback_failed'))
);--> statement-breakpoint
CREATE TABLE "release_commits" (
	"release_id" text,
	"revision" text,
	CONSTRAINT "release_commits_pkey" PRIMARY KEY("release_id","revision")
);--> statement-breakpoint
CREATE TABLE "releases" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"team_id" text,
	"repo_binding_id" text NOT NULL,
	"tag" text NOT NULL,
	"version" text NOT NULL,
	"prerelease" boolean NOT NULL,
	"revision" text,
	"branch" text,
	"squashed" boolean DEFAULT false NOT NULL,
	"previous_tag" text,
	"previous_known" boolean DEFAULT false NOT NULL,
	"title" text,
	"notes" text DEFAULT '' NOT NULL,
	"url" text,
	"run_id" text,
	"source" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"read_failures" integer DEFAULT 0 NOT NULL,
	"read_asked_at" timestamp,
	"announced_at" timestamp,
	"published_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "releases_source_check" CHECK ("source" IN ('run', 'forge')),
	CONSTRAINT "releases_state_check" CHECK ("state" IN ('pending', 'read', 'unreadable'))
);--> statement-breakpoint
CREATE TABLE "loop_input_defaults" (
	"workspace_id" text NOT NULL,
	"team_id" text,
	"project_id" text,
	"loop_slug" text NOT NULL,
	"when_clause" text,
	"values_json" jsonb NOT NULL,
	"off" boolean DEFAULT false NOT NULL,
	"changed_by_user_id" text NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "loop_input_defaults_scope_unique" UNIQUE NULLS NOT DISTINCT("workspace_id","team_id","project_id","loop_slug","when_clause"),
	CONSTRAINT "loop_input_defaults_one_layer_check" CHECK ("team_id" IS NULL OR "project_id" IS NULL),
	CONSTRAINT "loop_input_defaults_off_check" CHECK (NOT "off" OR "when_clause" IS NOT NULL)
);--> statement-breakpoint
CREATE TABLE "resource_holds" (
	"workspace_id" text,
	"resource" text,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"reason" text NOT NULL,
	"let_through" text[] DEFAULT '{}'::text[] NOT NULL,
	"held_at" timestamp NOT NULL,
	CONSTRAINT "resource_holds_pkey" PRIMARY KEY("workspace_id","resource")
);--> statement-breakpoint
ALTER TABLE "run_boundaries" DROP CONSTRAINT "run_boundaries_step_attempt_id_step_attempts_id_fkey";--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merge_revision" text;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merged_onto" text;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merged_head" text;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "walked_head" text;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merge_revision_lookups" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merge_revision_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merge_revision_asked_at" timestamp;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merged_at" timestamp;--> statement-breakpoint
UPDATE "change_requests" SET "merged_at" = coalesce("first_merged"."received_at", "change_requests"."updated_at")
FROM "change_requests" AS "merged" LEFT JOIN (
  -- Not observed_at: a late check's observation repeats the status Kitman knew, dated by the check.
  SELECT "change_request_id", min("created_at") AS "received_at" FROM "change_request_observations"
  WHERE "status" = 'merged' GROUP BY "change_request_id"
) AS "first_merged" ON "first_merged"."change_request_id" = "merged"."id"
WHERE "merged"."id" = "change_requests"."id" AND "change_requests"."status" = 'merged';--> statement-breakpoint
-- Every writer rewrites updated_at, and may write another status over merged; a forge does not un-merge, so merged_at only moves earlier.
CREATE FUNCTION kitman_change_request_merged_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'merged' THEN
    NEW.merged_at := least(NEW.merged_at, NEW.updated_at);
  ELSE
    NEW.merged_at := NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    NEW.merged_at := least(NEW.merged_at, OLD.merged_at);
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER change_requests_merged_at BEFORE INSERT OR UPDATE ON public.change_requests FOR EACH ROW EXECUTE FUNCTION kitman_change_request_merged_at();--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "merged_after" timestamp;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "reverted_at" timestamp;--> statement-breakpoint
ALTER TABLE "change_requests" ADD COLUMN "reverted_by_revision" text;--> statement-breakpoint
-- A ChangeRequest's status only moves toward merged, so one ever seen unmerged was unmerged when Kitman first recorded it.
UPDATE "change_requests" SET "merged_after" = "created_at" WHERE "status" <> 'merged' OR "id" IN (
  SELECT "change_request_id" FROM "change_request_observations" GROUP BY "change_request_id"
  HAVING min("observed_at") FILTER (WHERE "status" <> 'merged' AND "safe_evidence_json" ->> 'late' IS DISTINCT FROM 'true')
    < coalesce(min("observed_at") FILTER (WHERE "status" = 'merged'), 'infinity')
);--> statement-breakpoint
ALTER TABLE "milestones" ADD COLUMN "target_branch" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "target_branch" text;--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD COLUMN "deploy_targets_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "context_json" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input_sources_json" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "base_branch_layer" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "target_branch" text;--> statement-breakpoint
ALTER TABLE "approved_verifications" ADD COLUMN "kind" text DEFAULT 'check' NOT NULL;--> statement-breakpoint
ALTER TABLE "run_claim_waits" ADD COLUMN "change_request_id" text;--> statement-breakpoint
ALTER TABLE "run_claim_waits" ADD COLUMN "take_over" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "run_journal_deferreds" ADD COLUMN "resource" text;--> statement-breakpoint
ALTER TABLE "run_journal_deferreds" ADD COLUMN "ends" text[];--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "versions_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "compare_json" jsonb;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "command_json" jsonb;--> statement-breakpoint
CREATE INDEX "change_request_reviews_head_idx" ON "change_request_reviews" ("head_commit_sha");--> statement-breakpoint
CREATE INDEX "change_requests_merged_unrevised_idx" ON "change_requests" ("merge_revision_asked_at" NULLS FIRST,"last_observed_at","id") WHERE "status" = 'merged' AND "merge_revision" IS NULL;--> statement-breakpoint
CREATE INDEX "change_requests_repo_merge_revision_idx" ON "change_requests" ("repo_binding_id","merge_revision") WHERE "merge_revision" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "deploys_source_key_uidx" ON "deploys" ("workspace_id","source_key");--> statement-breakpoint
CREATE INDEX "deploys_target_idx" ON "deploys" ("repo_binding_id","target","deployed_at","id");--> statement-breakpoint
CREATE INDEX "deploys_workspace_deployed_idx" ON "deploys" ("workspace_id","deployed_at","id");--> statement-breakpoint
CREATE INDEX "release_commits_revision_idx" ON "release_commits" ("revision");--> statement-breakpoint
CREATE UNIQUE INDEX "releases_repo_tag_uidx" ON "releases" ("repo_binding_id","tag");--> statement-breakpoint
CREATE INDEX "releases_workspace_published_idx" ON "releases" ("workspace_id","published_at","id");--> statement-breakpoint
CREATE INDEX "releases_pending_idx" ON "releases" ("read_asked_at" NULLS FIRST,"id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "loop_input_defaults_loop_idx" ON "loop_input_defaults" ("workspace_id","loop_slug");--> statement-breakpoint
ALTER TABLE "deploys" ADD CONSTRAINT "deploys_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "deploys" ADD CONSTRAINT "deploys_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "deploys" ADD CONSTRAINT "deploys_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "release_commits" ADD CONSTRAINT "release_commits_release_id_releases_id_fkey" FOREIGN KEY ("release_id") REFERENCES "releases"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_repo_binding_id_repo_bindings_id_fkey" FOREIGN KEY ("repo_binding_id") REFERENCES "repo_bindings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "releases" ADD CONSTRAINT "releases_run_id_runs_id_fkey" FOREIGN KEY ("run_id") REFERENCES "runs"("id") ON DELETE SET NULL;--> statement-breakpoint
-- The Releases Runs cut before Kitman kept them, from each `release` Step's journalled result. They were announced
-- when they were cut, so none records `release.published` now; their previous version is read from the forge's tags.
INSERT INTO "releases" ("id", "workspace_id", "team_id", "repo_binding_id", "tag", "version", "prerelease", "revision", "branch", "title", "notes", "url", "run_id", "source", "state", "announced_at", "published_at")
SELECT DISTINCT ON (r."repo_binding_id", j."exit_json"->'value'->>'tag')
	'release-' || md5(r."repo_binding_id" || ':' || (j."exit_json"->'value'->>'tag')),
	r."workspace_id",
	coalesce(r."team_id", b."team_id"),
	r."repo_binding_id",
	j."exit_json"->'value'->>'tag',
	coalesce(substring(j."exit_json"->'value'->>'tag' from '\d.*$'), j."exit_json"->'value'->>'tag'),
	coalesce(substring(j."exit_json"->'value'->>'tag' from '\d.*$'), '') ~ '^\d+\.\d+\.\d+-[0-9A-Za-z.-]+(\+.*)?$',
	j."exit_json"->'value'->>'revision',
	coalesce(r."base_branch", b."default_target_branch"),
	notes."title",
	coalesce(notes."text", ''),
	j."exit_json"->'value'->>'url',
	r."id",
	'run',
	'pending',
	j."created_at",
	j."created_at"
FROM "run_journal_activities" j
JOIN "runs" r ON r."id" = j."run_id"
JOIN "repo_bindings" b ON b."id" = r."repo_binding_id" AND b."workspace_id" = r."workspace_id"
LEFT JOIN LATERAL (
	SELECT a."title", a."text"
	FROM "run_artifacts" a
	WHERE a."run_id" = r."id" AND a."kind" = 'release_notes' AND a."data_json"->>'tag' = j."exit_json"->'value'->>'tag'
	ORDER BY a."created_at" DESC
	LIMIT 1
) notes ON true
WHERE j."name" LIKE 'release/%'
	AND j."exit_json"->>'_tag' = 'Success'
	AND jsonb_typeof(j."exit_json"->'value'->'tag') = 'string'
	AND jsonb_typeof(j."exit_json"->'value'->'revision') = 'string'
ORDER BY r."repo_binding_id", j."exit_json"->'value'->>'tag', j."created_at"
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE "loop_input_defaults" ADD CONSTRAINT "loop_input_defaults_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_input_defaults" ADD CONSTRAINT "loop_input_defaults_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "loop_input_defaults" ADD CONSTRAINT "loop_input_defaults_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "resource_holds" ADD CONSTRAINT "resource_holds_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "applied_task_milestones" DROP CONSTRAINT "applied_task_milestones_source_kind_check", ADD CONSTRAINT "applied_task_milestones_source_kind_check" CHECK ("source_kind" IN ('run', 'change_request', 'release'));--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_release_trigger_check", ADD CONSTRAINT "projects_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project', 'manual'));--> statement-breakpoint
ALTER TABLE "team_delivery_settings" DROP CONSTRAINT "team_delivery_settings_release_trigger_check", ADD CONSTRAINT "team_delivery_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project', 'manual'));--> statement-breakpoint
ALTER TABLE "workspace_release_settings" DROP CONSTRAINT "workspace_release_settings_release_trigger_check", ADD CONSTRAINT "workspace_release_settings_release_trigger_check" CHECK ("release_trigger" IN ('merge', 'milestone', 'project', 'manual'));