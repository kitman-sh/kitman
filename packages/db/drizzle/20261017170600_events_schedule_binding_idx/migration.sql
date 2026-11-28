CREATE INDEX "events_schedule_binding_idx" ON "events" ("workspace_id",("source_json"->>'scheduleId'),("source_json"->>'bindingId')) WHERE "source_kind" = 'schedule';
