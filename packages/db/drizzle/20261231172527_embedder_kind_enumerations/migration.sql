CREATE TABLE "embedder_kind_enumerations" (
	"embedder_id" text,
	"kind" text,
	"cursor" text,
	"completed_at" timestamp,
	CONSTRAINT "embedder_kind_enumerations_pkey" PRIMARY KEY("embedder_id","kind")
);
--> statement-breakpoint
ALTER TABLE "embedder_kind_enumerations" ADD CONSTRAINT "embedder_kind_enumerations_embedder_id_embedders_id_fkey" FOREIGN KEY ("embedder_id") REFERENCES "embedders"("id") ON DELETE CASCADE;