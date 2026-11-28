ALTER TABLE "context_packs" ADD COLUMN "launch_brief_json" jsonb DEFAULT '{"mode":"implementation","taskTitle":"Unknown task","projectName":"Unknown project","summary":"No launch brief recorded."}' NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ADD COLUMN "context_index_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ADD COLUMN "retrieval_refs_json" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ADD COLUMN "relevance_summary_json" jsonb DEFAULT '{"included":[],"omitted":[],"notes":[]}' NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ADD COLUMN "budget_json" jsonb DEFAULT '{"maxMarkdownChars":100000,"markdownChars":0,"indexedItemCount":0,"retrievalRefCount":0}' NOT NULL;--> statement-breakpoint
ALTER TABLE "context_packs" ADD COLUMN "included_proposal_ids_json" jsonb DEFAULT '[]' NOT NULL;