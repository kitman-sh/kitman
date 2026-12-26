ALTER TABLE "run_verifications" ADD COLUMN "target_head" text;--> statement-breakpoint
ALTER TABLE "run_verifications" ADD COLUMN "proof_json" jsonb;--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD COLUMN "target_head" text;--> statement-breakpoint
-- `events` is outside drizzle-kit's schema, so its indexes are written by hand.
CREATE INDEX "events_pipeline_idx" ON "events" ("workspace_id","received_at") WHERE "event_type" IN ('branch.pipeline', 'change_request.pipeline');
