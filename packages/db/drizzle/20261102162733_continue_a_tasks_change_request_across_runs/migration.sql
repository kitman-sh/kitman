ALTER TABLE "runs" ADD COLUMN "continues_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "supersedes_change_request_id" text;--> statement-breakpoint
CREATE INDEX "runs_branch_idx" ON "runs" ("branch");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_continues_run_fkey" FOREIGN KEY ("continues_run_id") REFERENCES "runs"("id") ON DELETE SET NULL;