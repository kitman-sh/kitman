CREATE TABLE "task_thread_reactions" (
	"entry_id" text,
	"reaction" text,
	"actor_type" text,
	"actor_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "task_thread_reactions_pkey" PRIMARY KEY("entry_id","reaction","actor_type","actor_id")
);
--> statement-breakpoint
ALTER TABLE "task_thread_reactions" ADD CONSTRAINT "task_thread_reactions_entry_id_task_thread_entries_id_fkey" FOREIGN KEY ("entry_id") REFERENCES "task_thread_entries"("id") ON DELETE CASCADE;