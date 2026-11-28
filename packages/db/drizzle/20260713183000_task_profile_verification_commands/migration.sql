ALTER TABLE "task_profiles"
  ADD COLUMN IF NOT EXISTS "verification_commands_json" jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "task_profiles"
  ADD CONSTRAINT "task_profiles_verification_commands_array_check"
  CHECK (jsonb_typeof("verification_commands_json") = 'array' AND jsonb_array_length("verification_commands_json") <= 50);
