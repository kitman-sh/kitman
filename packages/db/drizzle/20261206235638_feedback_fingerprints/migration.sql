CREATE TABLE "feedback_fingerprints" (
	"fingerprint" text PRIMARY KEY,
	"current_task_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
