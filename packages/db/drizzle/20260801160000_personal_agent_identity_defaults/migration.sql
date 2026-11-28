CREATE TABLE "personal_agent_identity_defaults" (
  "id" text PRIMARY KEY NOT NULL,
  "workspace_id" text NOT NULL,
  "user_id" text NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
  "purpose" text NOT NULL,
  "agent_identity_id" text NOT NULL,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "personal_agent_identity_defaults_agent_identity_fkey"
    FOREIGN KEY ("agent_identity_id") REFERENCES "agents"("id") ON DELETE RESTRICT
);

CREATE UNIQUE INDEX "personal_agent_identity_defaults_workspace_user_purpose_uidx"
  ON "personal_agent_identity_defaults" ("workspace_id", "user_id", "purpose");
CREATE INDEX "personal_agent_identity_defaults_agent_identity_idx"
  ON "personal_agent_identity_defaults" ("agent_identity_id");
