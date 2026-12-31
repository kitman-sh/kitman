CREATE TABLE "decision_push_outbox" (
	"device_id" text,
	"workspace_id" text NOT NULL,
	"recipient_user_id" text NOT NULL,
	"decision_ref" text,
	"decision_id" text,
	"due_at" timestamp DEFAULT now() NOT NULL,
	"sent_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "decision_push_outbox_pkey" PRIMARY KEY("device_id","decision_ref","decision_id")
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD COLUMN "decisions" boolean DEFAULT true NOT NULL;--> statement-breakpoint
CREATE INDEX "decision_push_outbox_due_idx" ON "decision_push_outbox" ("due_at") WHERE "sent_at" IS NULL;--> statement-breakpoint
CREATE INDEX "decision_push_outbox_decision_idx" ON "decision_push_outbox" ("decision_ref","decision_id");--> statement-breakpoint
ALTER TABLE "decision_push_outbox" ADD CONSTRAINT "decision_push_outbox_device_id_push_subscriptions_id_fkey" FOREIGN KEY ("device_id") REFERENCES "push_subscriptions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_push_outbox" ADD CONSTRAINT "decision_push_outbox_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_decision_push(
  p_workspace_id text,
  p_decision_ref text,
  p_decision_id text,
  p_recipients text[]
)
 RETURNS void
 LANGUAGE plpgsql
AS $$
BEGIN
  IF p_recipients IS NULL OR cardinality(p_recipients) = 0 THEN
    RETURN;
  END IF;

  INSERT INTO "decision_push_outbox" (
    "device_id",
    "workspace_id",
    "recipient_user_id",
    "decision_ref",
    "decision_id",
    "due_at",
    "created_at"
  )
  SELECT
    ps."id",
    p_workspace_id,
    ps."user_id",
    p_decision_ref,
    p_decision_id,
    now(),
    now()
  FROM "push_subscriptions" AS ps
  WHERE ps."enabled" = true
    AND ps."decisions" = true
    AND ps."user_id" = ANY(p_recipients)
  ON CONFLICT ("device_id", "decision_ref", "decision_id") DO NOTHING;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_question_decision_push()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "new_in_needs_you" boolean;
  "old_in_needs_you" boolean;
  "recipients" text[];
BEGIN
  "new_in_needs_you" :=
    NEW."status" = 'open'
    AND (NEW."deferred_name" IS NOT NULL OR NEW."step_attempt_id" IS NOT NULL OR NEW."overturns_json" IS NOT NULL)
    AND (NEW."pm_turn" IS NULL OR NEW."pm_turn" = 'ended');

  IF NOT "new_in_needs_you" THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    "old_in_needs_you" :=
      OLD."status" = 'open'
      AND (OLD."deferred_name" IS NOT NULL OR OLD."step_attempt_id" IS NOT NULL OR OLD."overturns_json" IS NOT NULL)
      AND (OLD."pm_turn" IS NULL OR OLD."pm_turn" = 'ended');

    IF "old_in_needs_you" AND OLD."responder_policy_json" IS NOT DISTINCT FROM NEW."responder_policy_json" THEN
      RETURN NULL;
    END IF;
  END IF;

  SELECT array_agg(DISTINCT u) INTO "recipients"
  FROM unnest(
    coalesce(
      public.kitman_question_decision_inbox_recipients(NEW."workspace_id", NEW."responder_policy_json"),
      ARRAY[]::text[]
    )
  ) AS u
  WHERE u IS NOT NULL
    AND u <> ''
    AND EXISTS (
      SELECT 1
      FROM "runs" AS r
      WHERE r."id" = NEW."run_id"
        AND r."workspace_id" = NEW."workspace_id"
        AND (
          r."team_id" IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM "teams" AS t
            WHERE t."id" = r."team_id"
              AND t."visibility" = 'private'
              AND NOT EXISTS (
                SELECT 1
                FROM "team_members" AS tm
                WHERE tm."team_id" = t."id"
                  AND tm."user_id" = u
              )
          )
        )
    );

  PERFORM public.kitman_enqueue_decision_push(NEW."workspace_id", 'question', NEW."id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "questions_decision_push_trg"
AFTER INSERT OR UPDATE ON "questions"
FOR EACH ROW EXECUTE FUNCTION public.kitman_enqueue_question_decision_push();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.kitman_enqueue_proposal_decision_push()
 RETURNS trigger
 LANGUAGE plpgsql
AS $$
DECLARE
  "new_waiting" boolean;
  "old_waiting" boolean;
  "recipients" text[];
BEGIN
  "new_waiting" := NEW."status" IN ('proposed', 'in_review');

  IF NOT "new_waiting" THEN
    RETURN NULL;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    "old_waiting" := OLD."status" IN ('proposed', 'in_review');

    IF "old_waiting"
      AND OLD."approval_policy_json" IS NOT DISTINCT FROM NEW."approval_policy_json"
      AND OLD."team_id" IS NOT DISTINCT FROM NEW."team_id"
      AND OLD."target_type" IS NOT DISTINCT FROM NEW."target_type"
      AND OLD."target_id" IS NOT DISTINCT FROM NEW."target_id"
    THEN
      RETURN NULL;
    END IF;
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
    )
  ) AS u
  WHERE u IS NOT NULL
    AND u <> ''
    AND (
      NEW."target_type" <> 'mission'
      OR NEW."target_id" IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM "visions" AS v
        WHERE v."id" = NEW."target_id"
          AND v."visibility" = 'private'
          AND NOT EXISTS (
            SELECT 1
            FROM "vision_members" AS vm
            WHERE vm."vision_id" = v."id"
              AND vm."user_id" = u
          )
      )
    )
    AND (
      NEW."target_type" = 'mission'
      OR coalesce(NEW."approval_policy_json"->>'mode', '') = 'require_workspace_owner_or_admin'
      OR (
        NOT (NEW."proposed_by_actor_type" = 'human' AND NEW."proposed_by_actor_id" = u)
        AND (
          NEW."delegated_by_user_id" IS DISTINCT FROM u
          OR (
            NEW."target_type" = 'task'
            AND NEW."approval_policy_json"->>'mode' = 'require_other_team_member'
            AND NEW."proposed_by_actor_type" = 'delegated_agent'
            AND NEW."proposed_by_actor_id" LIKE 'run:%'
          )
        )
      )
    );

  PERFORM public.kitman_enqueue_decision_push(NEW."workspace_id", 'proposal', NEW."id", "recipients");
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "proposals_decision_push_trg"
AFTER INSERT OR UPDATE ON "proposals"
FOR EACH ROW EXECUTE FUNCTION public.kitman_enqueue_proposal_decision_push();