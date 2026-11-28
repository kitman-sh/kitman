UPDATE "work_sessions"
SET "project_id" = "work_items"."project_id"
FROM "work_items"
WHERE "work_sessions"."work_item_id" = "work_items"."id"
	AND "work_sessions"."project_id" <> "work_items"."project_id";--> statement-breakpoint
UPDATE "context_packs"
SET "project_id" = "work_items"."project_id"
FROM "work_items"
WHERE "context_packs"."work_item_id" = "work_items"."id"
	AND "context_packs"."project_id" <> "work_items"."project_id";--> statement-breakpoint
UPDATE "work_session_updates"
SET "work_item_id" = "work_sessions"."work_item_id"
FROM "work_sessions"
WHERE "work_session_updates"."session_id" = "work_sessions"."id"
	AND "work_session_updates"."work_item_id" <> "work_sessions"."work_item_id";--> statement-breakpoint
CREATE UNIQUE INDEX "work_items_id_project_id_uidx" ON "work_items" ("id","project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "work_sessions_id_work_item_id_uidx" ON "work_sessions" ("id","work_item_id");--> statement-breakpoint
ALTER TABLE "context_packs" ADD CONSTRAINT "context_packs_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_session_updates" ADD CONSTRAINT "work_session_updates_session_work_item_fkey" FOREIGN KEY ("session_id","work_item_id") REFERENCES "work_sessions"("id","work_item_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_sessions" ADD CONSTRAINT "work_sessions_work_item_project_fkey" FOREIGN KEY ("work_item_id","project_id") REFERENCES "work_items"("id","project_id") ON DELETE CASCADE;
