ALTER TABLE "repo_bindings" ADD COLUMN "subscriptions_blocked" boolean;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "subscriptions_blocked" boolean;--> statement-breakpoint
ALTER TABLE "policy_blocks" DROP CONSTRAINT "policy_blocks_policy_check", ADD CONSTRAINT "policy_blocks_policy_check" CHECK ("policy" IN ('webSearch', 'subscriptions'));