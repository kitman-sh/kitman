ALTER TABLE "missions" ADD COLUMN "proposal_id" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "proposal_revision" integer;--> statement-breakpoint
ALTER TABLE "proposals" ADD COLUMN "mission_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "missions_proposal_uidx" ON "missions" ("proposal_id") WHERE "proposal_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_proposal_id_proposals_id_fkey" FOREIGN KEY ("proposal_id") REFERENCES "proposals"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_mission_id_missions_id_fkey" FOREIGN KEY ("mission_id") REFERENCES "missions"("id") ON DELETE SET NULL;