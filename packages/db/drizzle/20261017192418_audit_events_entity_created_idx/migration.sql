DROP INDEX "audit_events_entity_idx";--> statement-breakpoint
CREATE INDEX "audit_events_entity_created_idx" ON "audit_events" ("entity_type","entity_id","created_at","id");