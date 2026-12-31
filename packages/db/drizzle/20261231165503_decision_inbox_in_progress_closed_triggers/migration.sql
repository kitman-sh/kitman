CREATE OR REPLACE FUNCTION public.kitman_question_decision_inbox_recipients(
  p_workspace_id text,
  p_responder_policy jsonb
)
 RETURNS text[]
 LANGUAGE sql
 STABLE
AS $$
  SELECT array_agg(DISTINCT u.user_id)
  FROM (
    SELECT jsonb_array_elements_text(coalesce(p_responder_policy->'eligibleMemberIds', '[]'::jsonb)) AS user_id
    UNION
    SELECT m."user_id"
    FROM "members" AS m
    WHERE m."organization_id" = p_workspace_id
      AND m."role" IN ('owner', 'admin')
      AND coalesce((p_responder_policy->>'allowWorkspaceAdmins')::boolean, false)
  ) AS u
  WHERE u.user_id IS NOT NULL AND u.user_id <> '';
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_run_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "workspace_id" text;
  "old_owner" text;
  "new_owner" text;
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "new_owner" := NEW."trigger_json"->'metadata'->>'requestedByUserId';
    SELECT array_agg(DISTINCT u) INTO "recipients"
    FROM (
      SELECT "new_owner" AS u
      UNION
      SELECT earlier."trigger_json"->'metadata'->>'requestedByUserId' AS u
      FROM "runs" AS earlier
      WHERE earlier."workspace_id" = NEW."workspace_id"
        AND earlier."parent_run_id" IS NULL
        AND earlier."id" <> NEW."id"
        AND earlier."status" IN ('failed', 'expired', 'canceled')
        AND (
          (NEW."task_id" IS NOT NULL AND earlier."task_id" = NEW."task_id")
          OR (NEW."retried_by_run_id" IS NOT NULL AND earlier."id" = NEW."retried_by_run_id")
        )
    ) AS owners
    WHERE u IS NOT NULL AND u <> '';
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := OLD."workspace_id";
    "old_owner" := OLD."trigger_json"->'metadata'->>'requestedByUserId';
    "recipients" := ARRAY["old_owner"];
  ELSE
    IF OLD."parent_run_id" IS NOT NULL AND NEW."parent_run_id" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    "old_owner" := OLD."trigger_json"->'metadata'->>'requestedByUserId';
    "new_owner" := NEW."trigger_json"->'metadata'->>'requestedByUserId';

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."parent_run_id" IS NOT DISTINCT FROM NEW."parent_run_id"
      AND OLD."paused_at" IS NOT DISTINCT FROM NEW."paused_at"
      AND OLD."retried_by_run_id" IS NOT DISTINCT FROM NEW."retried_by_run_id"
      AND OLD."display_since_kind" IS NOT DISTINCT FROM NEW."display_since_kind"
      AND OLD."display_since" IS NOT DISTINCT FROM NEW."display_since"
      AND OLD."task_id" IS NOT DISTINCT FROM NEW."task_id"
      AND OLD."not_resumable_reason" IS NOT DISTINCT FROM NEW."not_resumable_reason"
      AND OLD."latest_closure_json" IS NOT DISTINCT FROM NEW."latest_closure_json"
      AND "old_owner" IS NOT DISTINCT FROM "new_owner"
    THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY["old_owner", "new_owner"];
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients("workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "runs_decision_inbox_trg"
AFTER INSERT OR UPDATE OR DELETE ON "runs"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_run_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_task_state_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF OLD."state_category" IS NOT DISTINCT FROM NEW."state_category" THEN
    RETURN NULL;
  END IF;

  IF OLD."state_category" NOT IN ('completed', 'canceled') AND NEW."state_category" NOT IN ('completed', 'canceled') THEN
    RETURN NULL;
  END IF;

  SELECT array_agg(DISTINCT r."trigger_json"->'metadata'->>'requestedByUserId') INTO "recipients"
  FROM "runs" AS r
  WHERE r."workspace_id" = NEW."workspace_id"
    AND r."task_id" = NEW."id"
    AND r."parent_run_id" IS NULL
    AND r."status" IN ('failed', 'expired', 'canceled')
    AND r."trigger_json"->'metadata'->>'requestedByUserId' IS NOT NULL;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "tasks_state_decision_inbox_trg"
AFTER UPDATE ON "tasks"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_task_state_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_decision_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."question_id" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."question_id" IS NULL AND NEW."question_id" IS NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."write_backs_json" IS NOT DISTINCT FROM NEW."write_backs_json"
      AND OLD."precedent_json" IS NOT DISTINCT FROM NEW."precedent_json"
      AND OLD."chosen_by_json" IS NOT DISTINCT FROM NEW."chosen_by_json"
      AND OLD."choice_json" IS NOT DISTINCT FROM NEW."choice_json"
      AND OLD."no_pm" IS NOT DISTINCT FROM NEW."no_pm"
      AND OLD."supersedes_decision_id" IS NOT DISTINCT FROM NEW."supersedes_decision_id"
      AND OLD."title" IS NOT DISTINCT FROM NEW."title"
      AND OLD."question_id" IS NOT DISTINCT FROM NEW."question_id"
    THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM "questions" AS q
  CROSS JOIN LATERAL unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(q."workspace_id", q."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE q."id" IN (
    NEW."question_id",
    CASE WHEN TG_OP = 'UPDATE' THEN OLD."question_id" ELSE NULL END
  )
    AND u IS NOT NULL
    AND u <> '';

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "decisions_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "decisions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_decision_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_overturn_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."overturns_json" IS NULL THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."overturns_json" IS NULL AND NEW."overturns_json" IS NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."overturns_json" IS NOT DISTINCT FROM NEW."overturns_json"
    THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM "decisions" AS d
  JOIN "questions" AS q ON q."id" = d."question_id"
  CROSS JOIN LATERAL unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(q."workspace_id", q."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE d."id" IN (
    NEW."overturns_json"->>'decisionId',
    CASE WHEN TG_OP = 'UPDATE' THEN OLD."overturns_json"->>'decisionId' ELSE NULL END
  )
    AND u IS NOT NULL
    AND u <> '';

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "questions_overturn_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_overturn_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_proposal_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" NOT IN ('proposed', 'in_review') THEN
      RETURN NULL;
    END IF;

    "recipients" := public.kitman_proposal_decision_inbox_recipients(
      NEW."workspace_id",
      NEW."team_id",
      NEW."target_type",
      NEW."target_id",
      NEW."approval_policy_json"
    );
  ELSE
    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."approval_policy_json" IS NOT DISTINCT FROM NEW."approval_policy_json"
      AND OLD."team_id" IS NOT DISTINCT FROM NEW."team_id"
      AND OLD."target_type" IS NOT DISTINCT FROM NEW."target_type"
      AND OLD."target_id" IS NOT DISTINCT FROM NEW."target_id"
      AND OLD."asker_writing" IS NOT DISTINCT FROM NEW."asker_writing"
      AND OLD."title" IS NOT DISTINCT FROM NEW."title"
      AND OLD."summary" IS NOT DISTINCT FROM NEW."summary"
    THEN
      RETURN NULL;
    END IF;

    IF OLD."status" NOT IN ('proposed', 'in_review')
      AND NEW."status" NOT IN ('proposed', 'in_review')
      AND OLD."status" IS NOT DISTINCT FROM NEW."status"
    THEN
      RETURN NULL;
    END IF;

    SELECT array_agg(DISTINCT u) INTO "recipients"
    FROM unnest(
      coalesce(
        public.kitman_proposal_decision_inbox_recipients(
          NEW."workspace_id",
          NEW."team_id",
          NEW."target_type",
          NEW."target_id",
          NEW."approval_policy_json"
        ),
        ARRAY[]::text[]
      ) ||
      coalesce(
        public.kitman_proposal_decision_inbox_recipients(
          OLD."workspace_id",
          OLD."team_id",
          OLD."target_type",
          OLD."target_id",
          OLD."approval_policy_json"
        ),
        ARRAY[]::text[]
      )
    ) AS u
    WHERE u IS NOT NULL AND u <> '';
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;
