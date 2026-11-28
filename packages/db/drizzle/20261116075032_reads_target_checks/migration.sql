ALTER TABLE "approved_verifications" ADD COLUMN "reads_target" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_evidence" ADD COLUMN "reads_target" boolean DEFAULT false NOT NULL;--> statement-breakpoint
DROP INDEX "verification_evidence_tree_check_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "verification_evidence_tree_check_uidx" ON "verification_evidence" ("repo_binding_id","tree_fingerprint","name","command") WHERE "reads_target" = false;