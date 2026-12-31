CREATE OR REPLACE FUNCTION public.kitman_publish_decision_inbox_recipients(
  p_workspace_id text,
  p_user_ids text[]
)
 RETURNS void
 LANGUAGE plpgsql
AS $$
DECLARE
  "inserted_id" text;
BEGIN
  IF p_user_ids IS NULL OR cardinality(p_user_ids) = 0 THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('kitman.live_events.commit_order', 0));

  FOR "inserted_id" IN
    INSERT INTO "live_events" (
      "id",
      "workspace_id",
      "recipient_user_id",
      "type",
      "source",
      "subject",
      "data_json",
      "invalidation_keys"
    )
    SELECT
      gen_random_uuid()::text,
      p_workspace_id,
      recipient.user_id,
      'dev.kitman.decision_inbox.changed.v1',
      'kitman.decision_inbox',
      'decision_inbox:' || recipient.user_id,
      jsonb_build_object(
        'kind', 'decision_inbox',
        'operation', 'changed',
        'workspaceId', p_workspace_id
      ),
      jsonb_build_array('decisionInbox:' || recipient.user_id)
    FROM (
      SELECT DISTINCT u AS user_id
      FROM unnest(p_user_ids) AS u
      WHERE u IS NOT NULL AND u <> ''
    ) AS recipient
    RETURNING "id"
  LOOP
    PERFORM pg_notify(
      'kitman_live_event_fanout',
      json_build_object('eventId', "inserted_id", 'workspaceId', p_workspace_id)::text
    );
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_question_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'open' OR NEW."pm_turn" = 'open' THEN
      RETURN NULL;
    END IF;
  ELSE
    IF OLD."status" IS NOT DISTINCT FROM NEW."status"
      AND OLD."pm_turn" IS NOT DISTINCT FROM NEW."pm_turn"
      AND OLD."responder_policy_json" IS NOT DISTINCT FROM NEW."responder_policy_json"
      AND OLD."pending_answer_json" IS NOT DISTINCT FROM NEW."pending_answer_json"
      AND OLD."handed_on_json" IS NOT DISTINCT FROM NEW."handed_on_json"
      AND OLD."asker_writing" IS NOT DISTINCT FROM NEW."asker_writing"
      AND OLD."decision_kind" IS NOT DISTINCT FROM NEW."decision_kind"
      AND OLD."prompt" IS NOT DISTINCT FROM NEW."prompt"
      AND OLD."decision_options_json" IS NOT DISTINCT FROM NEW."decision_options_json"
      AND OLD."drafted_options_json" IS NOT DISTINCT FROM NEW."drafted_options_json"
    THEN
      RETURN NULL;
    END IF;

    IF OLD."pm_turn" = 'open' AND NEW."pm_turn" = 'open' THEN
      RETURN NULL;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT u.user_id) INTO "recipients"
    FROM (
      SELECT jsonb_array_elements_text(coalesce(NEW."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT m."user_id"
      FROM "members" AS m
      WHERE m."organization_id" = NEW."workspace_id"
        AND m."role" IN ('owner', 'admin')
        AND coalesce((NEW."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
    ) AS u
    WHERE u.user_id IS NOT NULL AND u.user_id <> '';
  ELSE
    SELECT array_agg(DISTINCT u.user_id) INTO "recipients"
    FROM (
      SELECT jsonb_array_elements_text(coalesce(NEW."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT jsonb_array_elements_text(coalesce(OLD."responder_policy_json"->'eligibleMemberIds', '[]'::jsonb)) AS user_id
      UNION
      SELECT m."user_id"
      FROM "members" AS m
      WHERE m."organization_id" = NEW."workspace_id"
        AND m."role" IN ('owner', 'admin')
        AND (
          coalesce((NEW."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
          OR coalesce((OLD."responder_policy_json"->>'allowWorkspaceAdmins')::boolean, false)
        )
    ) AS u
    WHERE u.user_id IS NOT NULL AND u.user_id <> '';
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients(NEW."workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "questions_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_question_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_proposal_decision_inbox_recipients(
  p_workspace_id text,
  p_team_id text,
  p_target_type text,
  p_target_id text,
  p_approval_policy jsonb
)
 RETURNS text[]
 LANGUAGE sql
 STABLE
AS $$
  SELECT array_agg(DISTINCT u.user_id)
  FROM (
    SELECT v."owner_id" AS user_id
    FROM "visions" AS v
    WHERE p_target_type = 'mission'
      AND p_target_id IS NOT NULL
      AND v."id" = p_target_id
      AND v."owner_id" IS NOT NULL
    UNION
    SELECT m."user_id"
    FROM "members" AS m
    WHERE m."organization_id" = p_workspace_id
      AND (
        (
          (p_target_type = 'mission' OR p_approval_policy->>'mode' = 'require_workspace_owner_or_admin')
          AND m."role" IN ('owner', 'admin')
        )
        OR (
          p_target_type <> 'mission'
          AND coalesce(p_approval_policy->>'mode', '') <> 'require_workspace_owner_or_admin'
          AND (
            p_team_id IS NULL
            OR NOT EXISTS (
              SELECT 1
              FROM "teams" AS t
              WHERE t."id" = p_team_id
                AND t."visibility" = 'private'
                AND NOT EXISTS (
                  SELECT 1
                  FROM "team_members" AS tm
                  WHERE tm."team_id" = t."id"
                    AND tm."user_id" = m."user_id"
                )
            )
          )
        )
      )
  ) AS u
  WHERE u.user_id IS NOT NULL AND u.user_id <> '';
$$;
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
    IF OLD."status" NOT IN ('proposed', 'in_review') AND NEW."status" NOT IN ('proposed', 'in_review') THEN
      RETURN NULL;
    END IF;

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
--> statement-breakpoint
CREATE TRIGGER "proposals_decision_inbox_trg"
AFTER INSERT OR UPDATE ON "proposals"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_proposal_decision_inbox();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_publish_mission_draft_decision_inbox()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "workspace_id" text;
  "recipients" text[];
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."posted_at" IS NOT NULL OR NEW."addressee_user_id" IS NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY[NEW."addressee_user_id"];
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD."posted_at" IS NOT NULL OR OLD."addressee_user_id" IS NULL THEN
      RETURN NULL;
    END IF;

    "workspace_id" := OLD."workspace_id";
    "recipients" := ARRAY[OLD."addressee_user_id"];
  ELSE
    IF OLD."posted_at" IS NOT NULL AND NEW."posted_at" IS NOT NULL THEN
      RETURN NULL;
    END IF;

    IF OLD."addressee_user_id" IS NOT DISTINCT FROM NEW."addressee_user_id"
      AND OLD."posted_at" IS NOT DISTINCT FROM NEW."posted_at"
      AND OLD."health" IS NOT DISTINCT FROM NEW."health"
      AND OLD."note" IS NOT DISTINCT FROM NEW."note"
    THEN
      RETURN NULL;
    END IF;

    "workspace_id" := NEW."workspace_id";
    "recipients" := ARRAY[OLD."addressee_user_id", NEW."addressee_user_id"];
  END IF;

  PERFORM public.kitman_publish_decision_inbox_recipients("workspace_id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "mission_updates_decision_inbox_trg"
AFTER INSERT OR UPDATE OR DELETE ON "mission_updates"
FOR EACH ROW EXECUTE FUNCTION public.kitman_publish_mission_draft_decision_inbox();
