ALTER TABLE "verification_evidence" ADD COLUMN "working_directory" text DEFAULT '' NOT NULL;--> statement-breakpoint
DROP INDEX "verification_evidence_tree_check_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "verification_evidence_tree_check_uidx" ON "verification_evidence" ("repo_binding_id","tree_fingerprint","name","command","working_directory") WHERE "reads_target" = false;