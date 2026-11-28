CREATE TABLE "notifications" (
	"id" text PRIMARY KEY,
	"recipient_user_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"subject_kind" text NOT NULL,
	"subject_id" text NOT NULL,
	"actor_id" text,
	"cause" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"read_at" timestamp
);
--> statement-breakpoint
ALTER TABLE "live_events" ADD COLUMN "recipient_user_id" text;--> statement-breakpoint
CREATE INDEX "live_events_recipient_created_idx" ON "live_events" ("recipient_user_id","created_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_cause_uidx" ON "notifications" ("recipient_user_id","subject_kind","subject_id","kind","cause");--> statement-breakpoint
CREATE INDEX "notifications_recipient_created_idx" ON "notifications" ("recipient_user_id","workspace_id","created_at","id");--> statement-breakpoint
-- A Notification reaches only its recipient's `user` live scope.
CREATE OR REPLACE FUNCTION "kitman_publish_notification"() RETURNS trigger AS $$
DECLARE
  "event_id" text := gen_random_uuid()::text;
BEGIN
  INSERT INTO "live_events" ("id", "workspace_id", "recipient_user_id", "type", "source", "subject", "data_json")
  VALUES (
    "event_id",
    NEW."workspace_id",
    NEW."recipient_user_id",
    'dev.kitman.notification.created.v1',
    'kitman.notification',
    'notification:' || NEW."id",
    jsonb_build_object(
      'kind', 'notification',
      'operation', 'created',
      'workspaceId', NEW."workspace_id",
      'notificationId', NEW."id",
      'notificationKind', NEW."kind"
    )
  );

  PERFORM pg_notify(
    'kitman_live_event_fanout',
    json_build_object('eventId', "event_id", 'workspaceId', NEW."workspace_id")::text
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "notifications_live_insert" AFTER INSERT ON "notifications"
FOR EACH ROW EXECUTE FUNCTION "kitman_publish_notification"();
