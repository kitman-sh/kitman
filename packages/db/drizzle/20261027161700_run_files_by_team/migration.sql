-- A Run File belongs to its Run's Team, as the Codebase it named was folded into one.
ALTER TABLE "run_files" RENAME COLUMN "codebase_id" TO "team_id";--> statement-breakpoint
UPDATE "run_files" f SET "team_id" = r."team_id" FROM "runs" r WHERE r."id" = f."run_id";--> statement-breakpoint
ALTER INDEX "run_files_workspace_codebase_idx" RENAME TO "run_files_workspace_team_idx";--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_team_id_teams_id_fkey" FOREIGN KEY ("team_id") REFERENCES "teams"("id") ON DELETE RESTRICT;
