ALTER TABLE "change_requests" ADD COLUMN "provider_repository_id" text;--> statement-breakpoint
UPDATE "change_requests" AS "change_request"
SET "provider_repository_id" = COALESCE(
  (
    SELECT "delivery_change_request"."provider_repository_id"
    FROM "delivery_change_requests" AS "delivery_change_request"
    WHERE "delivery_change_request"."workspace_id" = "change_request"."workspace_id"
      AND "delivery_change_request"."project_id" = "change_request"."project_id"
      AND "delivery_change_request"."task_id" = "change_request"."task_id"
      AND "delivery_change_request"."provider" = "change_request"."provider"
      AND lower("delivery_change_request"."host") = lower("change_request"."host")
      AND "delivery_change_request"."external_id" = "change_request"."external_id"
    ORDER BY "delivery_change_request"."created_at" ASC, "delivery_change_request"."id" ASC
    LIMIT 1
  ),
  'legacy:' || "change_request"."provider" || ':' || lower("change_request"."host") || ':' ||
    lower("change_request"."owner") || '/' || lower("change_request"."repository_name")
);--> statement-breakpoint
ALTER TABLE "change_requests" ALTER COLUMN "provider_repository_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD COLUMN "change_request_id" text;--> statement-breakpoint
DROP INDEX "change_requests_provider_external_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "change_requests_provider_external_uidx" ON "change_requests" ("repo_binding_id","provider","host","provider_repository_id","external_id");--> statement-breakpoint
CREATE INDEX "delivery_attempts_change_request_idx" ON "delivery_attempts" ("change_request_id","created_at","id");--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_change_request_project_fkey" FOREIGN KEY ("change_request_id","project_id") REFERENCES "change_requests"("id","project_id") ON DELETE RESTRICT;
