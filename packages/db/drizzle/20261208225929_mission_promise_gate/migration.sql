ALTER TABLE "missions" ADD COLUMN "promise" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "gate_task_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "missions_gate_task_uidx" ON "missions" ("gate_task_id") WHERE "gate_task_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_gate_task_id_tasks_id_fkey" FOREIGN KEY ("gate_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;