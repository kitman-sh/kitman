CREATE TABLE "change_request_observations" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"change_request_id" text NOT NULL,
	"status" text NOT NULL,
	"draft" boolean NOT NULL,
	"head_sha" text,
	"base_sha" text,
	"provider_object_digest" text,
	"safe_evidence_json" jsonb DEFAULT '{}' NOT NULL,
	"observed_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "change_requests" ALTER COLUMN "loop_step_attempt_id" DROP NOT NULL;--> statement-breakpoint
INSERT INTO "change_request_observations" (
	"id",
	"workspace_id",
	"project_id",
	"change_request_id",
	"status",
	"draft",
	"head_sha",
	"base_sha",
	"provider_object_digest",
	"safe_evidence_json",
	"observed_at",
	"created_at"
)
SELECT
	"observation"."id",
	"observation"."workspace_id",
	"observation"."project_id",
	"canonical"."id",
	"observation"."status",
	"observation"."status" = 'draft',
	"observation"."head_sha",
	"observation"."base_sha",
	"observation"."provider_object_digest",
	"observation"."safe_evidence_json",
	"observation"."created_at",
	"observation"."created_at"
FROM "delivery_change_request_observations" AS "observation"
JOIN "delivery_change_requests" AS "legacy"
	ON "legacy"."id" = "observation"."delivery_change_request_id"
	AND "legacy"."project_id" = "observation"."project_id"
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
CREATE INDEX "change_request_observations_request_observed_idx" ON "change_request_observations" ("change_request_id","observed_at","id");--> statement-breakpoint
ALTER TABLE "change_request_observations" ADD CONSTRAINT "change_request_observations_request_project_fkey" FOREIGN KEY ("change_request_id","project_id") REFERENCES "change_requests"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "change_request_observations" ADD CONSTRAINT "change_request_observations_project_workspace_fkey" FOREIGN KEY ("project_id","workspace_id") REFERENCES "projects"("id","workspace_id") ON DELETE CASCADE;
