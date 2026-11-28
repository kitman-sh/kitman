CREATE INDEX "task_keys_key_trgm_idx" ON "task_keys" USING gin ("key" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "tasks_title_trgm_idx" ON "tasks" USING gin ("title" gin_trgm_ops);