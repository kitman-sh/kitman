ALTER TABLE "delivery_change_request_observations" DROP CONSTRAINT "delivery_change_request_observations_request_project_fkey";--> statement-breakpoint
INSERT INTO "change_requests" (
	"id", "workspace_id", "project_id", "task_id", "repo_binding_id", "provider", "host", "owner",
	"repository_name", "provider_repository_id", "url", "external_id", "title", "source_branch", "target_branch",
	"status", "draft", "provider_metadata_json", "last_observed_at", "created_by_actor_type", "created_by_actor_id",
	"created_at", "updated_at"
)
SELECT
	"legacy"."id",
	"legacy"."workspace_id",
	"legacy"."project_id",
	"legacy"."task_id",
	"policy"."repo_binding_id",
	"legacy"."provider",
	"legacy"."host",
	COALESCE("policy"."repository_identity_json"->>'owner', "binding"."owner"),
	COALESCE("policy"."repository_identity_json"->>'repositoryName', "binding"."name"),
	"legacy"."provider_repository_id",
	CASE
		WHEN "legacy"."provider" = 'github' THEN
			'https://' || "legacy"."host" || '/' || COALESCE("policy"."repository_identity_json"->>'owner', "binding"."owner") || '/' || COALESCE("policy"."repository_identity_json"->>'repositoryName', "binding"."name") || '/pull/' || "legacy"."external_id"
		WHEN "legacy"."provider" = 'gitlab' THEN
			'https://' || "legacy"."host" || '/' || COALESCE("policy"."repository_identity_json"->>'owner', "binding"."owner") || '/' || COALESCE("policy"."repository_identity_json"->>'repositoryName', "binding"."name") || '/-/merge_requests/' || "legacy"."external_id"
		ELSE COALESCE("binding"."repository_url", 'https://' || "legacy"."host")
	END,
	"legacy"."external_id",
	'Delivery ChangeRequest ' || "legacy"."external_id",
	"legacy"."source_ref",
	"legacy"."target_ref",
	"legacy"."status",
	"legacy"."status" = 'draft',
	jsonb_build_object('headCommitSha', "legacy"."head_sha", 'baseCommitSha', "legacy"."base_sha"),
	"legacy"."created_at",
	"legacy"."created_by_actor_type",
	"legacy"."created_by_actor_id",
	"legacy"."created_at",
	"legacy"."created_at"
FROM "delivery_change_requests" AS "legacy"
JOIN "delivery_attempts" AS "attempt" ON "attempt"."id" = "legacy"."delivery_attempt_id"
JOIN "delivery_policies" AS "policy" ON "policy"."id" = "attempt"."policy_id" AND "policy"."workspace_id" = "legacy"."workspace_id"
JOIN "repo_bindings" AS "binding" ON "binding"."id" = "policy"."repo_binding_id" AND "binding"."project_id" = "legacy"."project_id"
ON CONFLICT ("repo_binding_id", "provider", "host", "provider_repository_id", "external_id") DO NOTHING;--> statement-breakpoint
INSERT INTO "change_request_observations" (
	"id", "workspace_id", "project_id", "change_request_id", "status", "draft", "head_sha", "base_sha",
	"provider_object_digest", "safe_evidence_json", "observed_at", "created_at"
)
SELECT
	"observation"."id", "observation"."workspace_id", "observation"."project_id", "canonical"."id",
	"observation"."status", "observation"."status" = 'draft', "observation"."head_sha", "observation"."base_sha",
	"observation"."provider_object_digest", "observation"."safe_evidence_json", "observation"."created_at", "observation"."created_at"
FROM "delivery_change_request_observations" AS "observation"
JOIN "delivery_change_requests" AS "legacy" ON "legacy"."id" = "observation"."delivery_change_request_id" AND "legacy"."project_id" = "observation"."project_id"
JOIN "change_requests" AS "canonical"
	ON "canonical"."workspace_id" = "legacy"."workspace_id"
	AND "canonical"."project_id" = "legacy"."project_id"
	AND "canonical"."task_id" = "legacy"."task_id"
	AND "canonical"."provider" = "legacy"."provider"
	AND lower("canonical"."host") = lower("legacy"."host")
	AND "canonical"."provider_repository_id" = "legacy"."provider_repository_id"
	AND "canonical"."external_id" = "legacy"."external_id"
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
UPDATE "delivery_attempts" AS "attempt"
SET "change_request_id" = "canonical"."id"
FROM "delivery_change_requests" AS "legacy"
JOIN "change_requests" AS "canonical"
	ON "canonical"."workspace_id" = "legacy"."workspace_id"
	AND "canonical"."project_id" = "legacy"."project_id"
	AND "canonical"."task_id" = "legacy"."task_id"
	AND "canonical"."provider" = "legacy"."provider"
	AND lower("canonical"."host") = lower("legacy"."host")
	AND "canonical"."provider_repository_id" = "legacy"."provider_repository_id"
	AND "canonical"."external_id" = "legacy"."external_id"
WHERE "legacy"."delivery_attempt_id" = "attempt"."id";--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (
		SELECT 1
		FROM "delivery_change_requests" AS "legacy"
		JOIN "delivery_attempts" AS "attempt" ON "attempt"."id" = "legacy"."delivery_attempt_id"
		WHERE "attempt"."change_request_id" IS NULL
	) THEN
		RAISE EXCEPTION 'Canonical ChangeRequest cutover left unmapped delivery evidence';
	END IF;
END $$;--> statement-breakpoint
DROP TABLE "delivery_change_request_observations";--> statement-breakpoint
DROP TABLE "delivery_change_requests";
