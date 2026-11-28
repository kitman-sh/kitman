ALTER TABLE "repo_bindings" ADD COLUMN "webhook_json" jsonb;--> statement-breakpoint
ALTER TABLE "repo_bindings" ADD COLUMN "encrypted_webhook_secret_json" jsonb;