CREATE TABLE "embedding_turns" (
	"workspace_id" text PRIMARY KEY,
	"last_claimed_at" timestamp NOT NULL
);
--> statement-breakpoint
ALTER TABLE "work_units" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "embedding_sources_lease_work_unit_idx" ON "embedding_sources" ("lease_work_unit_id") WHERE "lease_work_unit_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "embedding_turns_last_claimed_at_idx" ON "embedding_turns" ("last_claimed_at");--> statement-breakpoint
CREATE INDEX "work_units_embedding_idx" ON "work_units" ("created_at") WHERE "status" = 'active' AND "kind" = 'embedding';--> statement-breakpoint
ALTER TABLE "embedding_turns" ADD CONSTRAINT "embedding_turns_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_embedding_run_id_check" CHECK (("kind" = 'embedding') = ("run_id" IS NULL));--> statement-breakpoint
ALTER TABLE "work_units" ADD CONSTRAINT "work_units_embedding_capacity_slot_check" CHECK ("kind" <> 'embedding' OR "capacity_slot" IS NULL);--> statement-breakpoint
ALTER TABLE "work_units" DROP CONSTRAINT "work_units_kind_check", ADD CONSTRAINT "work_units_kind_check" CHECK ("kind" IN ('orchestration', 'agent_step', 'verification', 'embedding'));