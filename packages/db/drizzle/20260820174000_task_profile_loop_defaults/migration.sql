ALTER TABLE "task_profiles" ADD COLUMN "default_loop_ref_json" jsonb;
--> statement-breakpoint
ALTER TABLE "task_profiles" ADD CONSTRAINT "task_profiles_default_loop_ref_object_check" CHECK ("default_loop_ref_json" IS NULL OR jsonb_typeof("default_loop_ref_json") = 'object');
--> statement-breakpoint
ALTER TABLE "task_loop_bindings" ADD COLUMN "loop_ref_json" jsonb;
--> statement-breakpoint
ALTER TABLE "task_loop_bindings" ADD CONSTRAINT "task_loop_bindings_loop_ref_object_check" CHECK ("loop_ref_json" IS NULL OR jsonb_typeof("loop_ref_json") = 'object');
--> statement-breakpoint
UPDATE "task_profiles"
SET "default_loop_ref_json" = '{"slug":"engineering","alias":"stable"}'::jsonb
WHERE "key" IN ('bug', 'feature', 'design_migration_feature', 'incident');
