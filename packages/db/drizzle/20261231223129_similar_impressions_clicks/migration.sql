CREATE TABLE "similar_clicks" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"impression_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"ref_kind" text NOT NULL,
	"ref_id" text NOT NULL,
	"rank" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "similar_clicks_actor_type_check" CHECK ("actor_type" IN ('human', 'delegated_agent', 'agent')),
	CONSTRAINT "similar_clicks_ref_kind_check" CHECK ("ref_kind" IN ('task', 'memory', 'decision', 'run_output', 'review_finding', 'kitman_feedback')),
	CONSTRAINT "similar_clicks_rank_check" CHECK ("rank" >= 1)
);
--> statement-breakpoint
CREATE TABLE "similar_impressions" (
	"id" text PRIMARY KEY,
	"workspace_id" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"call_site" text NOT NULL,
	"unit_kind" text,
	"unit_id" text,
	"arm" text,
	"mode" text NOT NULL,
	"lexical_reason" text,
	"returned_refs_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "similar_impressions_actor_type_check" CHECK ("actor_type" IN ('human', 'delegated_agent', 'agent')),
	CONSTRAINT "similar_impressions_call_site_check" CHECK ("call_site" IN ('search', 'related', 'create_dialog', 'task_suggestions', 'classifier', 'dedupe')),
	CONSTRAINT "similar_impressions_mode_check" CHECK ("mode" IN ('hybrid', 'lexical_only')),
	CONSTRAINT "similar_impressions_lexical_reason_check" CHECK ("lexical_reason" IS NULL OR "lexical_reason" IN ('no_embedder', 'no_vectors', 'opted_out', 'no_runner', 'timed_out')),
	CONSTRAINT "similar_impressions_returned_refs_array_check" CHECK (jsonb_typeof("returned_refs_json") = 'array'),
	CONSTRAINT "similar_impressions_unit_pair_check" CHECK (("unit_kind" IS NULL) = ("unit_id" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD COLUMN "impression_id" text;--> statement-breakpoint
CREATE INDEX "relation_suggestions_impression_idx" ON "relation_suggestions" ("impression_id");--> statement-breakpoint
CREATE UNIQUE INDEX "similar_clicks_impression_ref_uidx" ON "similar_clicks" ("impression_id","ref_kind","ref_id");--> statement-breakpoint
CREATE INDEX "similar_clicks_workspace_created_idx" ON "similar_clicks" ("workspace_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "similar_impressions_id_workspace_uidx" ON "similar_impressions" ("id","workspace_id");--> statement-breakpoint
CREATE INDEX "similar_impressions_workspace_site_created_idx" ON "similar_impressions" ("workspace_id","call_site","created_at");--> statement-breakpoint
CREATE INDEX "similar_impressions_workspace_actor_idx" ON "similar_impressions" ("workspace_id","actor_type","actor_id");--> statement-breakpoint
CREATE INDEX "similar_impressions_workspace_unit_idx" ON "similar_impressions" ("workspace_id","unit_kind","unit_id");--> statement-breakpoint
ALTER TABLE "relation_suggestions" ADD CONSTRAINT "relation_suggestions_impression_id_similar_impressions_id_fkey" FOREIGN KEY ("impression_id") REFERENCES "similar_impressions"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "similar_clicks" ADD CONSTRAINT "similar_clicks_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "similar_clicks" ADD CONSTRAINT "similar_clicks_impression_id_similar_impressions_id_fkey" FOREIGN KEY ("impression_id") REFERENCES "similar_impressions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "similar_clicks" ADD CONSTRAINT "similar_clicks_impression_workspace_fkey" FOREIGN KEY ("impression_id","workspace_id") REFERENCES "similar_impressions"("id","workspace_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "similar_impressions" ADD CONSTRAINT "similar_impressions_workspace_id_organizations_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "organizations"("id") ON DELETE CASCADE;