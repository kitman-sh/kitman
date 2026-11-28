ALTER TABLE "notifications" ADD COLUMN "done_at" timestamp;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "snoozed_until" timestamp;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "resolved_at" timestamp;--> statement-breakpoint
CREATE INDEX "notifications_recipient_open_idx" ON "notifications" ("recipient_user_id","done_at","resolved_at","created_at");--> statement-breakpoint
CREATE INDEX "notifications_subject_idx" ON "notifications" ("subject_kind","subject_id");--> statement-breakpoint
ALTER TABLE "work_follows" DROP CONSTRAINT "work_follows_preset_check", ADD CONSTRAINT "work_follows_preset_check" CHECK ("preset" IN ('attention', 'all', 'unsubscribed'));--> statement-breakpoint
-- A Notification's changes reach its recipient's `user` live scope, keyed `inbox:<userId>`.
CREATE OR REPLACE FUNCTION "kitman_publish_notification"() RETURNS trigger AS $$
DECLARE
  "event_id" text := gen_random_uuid()::text;
BEGIN
  INSERT INTO "live_events" ("id", "workspace_id", "recipient_user_id", "type", "source", "subject", "data_json", "invalidation_keys")
  VALUES (
    "event_id",
    NEW."workspace_id",
    NEW."recipient_user_id",
    CASE WHEN TG_OP = 'INSERT' THEN 'dev.kitman.notification.created.v1' ELSE 'dev.kitman.notification.updated.v1' END,
    'kitman.notification',
    'notification:' || NEW."id",
    jsonb_build_object(
      'kind', 'notification',
      'operation', CASE WHEN TG_OP = 'INSERT' THEN 'created' ELSE 'updated' END,
      'workspaceId', NEW."workspace_id",
      'notificationId', NEW."id",
      'notificationKind', NEW."kind"
    ),
    jsonb_build_array('inbox:' || NEW."recipient_user_id")
  );

  PERFORM pg_notify(
    'kitman_live_event_fanout',
    json_build_object('eventId', "event_id", 'workspaceId', NEW."workspace_id")::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "notifications_live_update" AFTER UPDATE ON "notifications"
FOR EACH ROW WHEN (OLD IS DISTINCT FROM NEW) EXECUTE FUNCTION "kitman_publish_notification"();
