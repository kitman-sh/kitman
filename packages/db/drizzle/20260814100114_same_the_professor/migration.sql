ALTER TABLE "change_request_association_conflicts" ADD COLUMN "title" text NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "source_branch" text NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "target_branch" text NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "change_request_status" text NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "draft" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "provider_metadata_json" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "change_request_association_conflicts" ADD CONSTRAINT "change_request_association_conflicts_revision_check" CHECK ("revision" > 0);--> statement-breakpoint
ALTER TABLE "change_request_ownership_transitions" DROP CONSTRAINT "change_request_ownership_transitions_revision_check", ADD CONSTRAINT "change_request_ownership_transitions_revision_check" CHECK ("previous_revision" >= 0 AND "association_revision" = "previous_revision" + 1);