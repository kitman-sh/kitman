ALTER TABLE "proposals" ADD COLUMN "pm_vision_id" text;--> statement-breakpoint
ALTER TABLE "visions" ADD COLUMN "pm_proposed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_pm_vision_id_visions_id_fkey" FOREIGN KEY ("pm_vision_id") REFERENCES "visions"("id") ON DELETE SET NULL;