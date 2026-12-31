CREATE TABLE "review_finding_texts" (
	"artifact_id" text,
	"finding_id" text,
	"ordinal" integer NOT NULL,
	"detail" text NOT NULL,
	"search" tsvector GENERATED ALWAYS AS (to_tsvector('english', "review_finding_texts"."detail")) STORED NOT NULL,
	CONSTRAINT "review_finding_texts_pkey" PRIMARY KEY("artifact_id","finding_id"),
	CONSTRAINT "review_finding_texts_ordinal_check" CHECK ("ordinal" >= 0)
);
--> statement-breakpoint
ALTER TABLE "decisions" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', "decisions"."title"), 'A') || setweight(to_tsvector('english', "decisions"."decision" || ' ' || "decisions"."rationale"), 'B') || setweight(jsonb_to_tsvector('english', "decisions"."alternatives_json", '["string"]'::jsonb), 'B') || setweight(jsonb_to_tsvector('english', "decisions"."consequences_json", '["string"]'::jsonb), 'B')) STORED;--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "search" tsvector GENERATED ALWAYS AS (to_tsvector('english', "memories"."content")) STORED;--> statement-breakpoint
CREATE INDEX "decisions_search_idx" ON "decisions" USING gin ("search");--> statement-breakpoint
CREATE INDEX "memories_search_idx" ON "memories" USING gin ("search");--> statement-breakpoint
CREATE INDEX "review_finding_texts_artifact_ordinal_idx" ON "review_finding_texts" ("artifact_id","ordinal");--> statement-breakpoint
CREATE INDEX "review_finding_texts_search_idx" ON "review_finding_texts" USING gin ("search");--> statement-breakpoint
ALTER TABLE "review_finding_texts" ADD CONSTRAINT "review_finding_texts_artifact_id_run_artifacts_id_fkey" FOREIGN KEY ("artifact_id") REFERENCES "run_artifacts"("id") ON DELETE CASCADE;--> statement-breakpoint
INSERT INTO "review_finding_texts" ("artifact_id", "finding_id", "ordinal", "detail")
SELECT
	deduped."artifact_id",
	deduped."finding_id",
	(ROW_NUMBER() OVER (PARTITION BY deduped."artifact_id" ORDER BY deduped."pos") - 1)::integer AS "ordinal",
	deduped."detail"
FROM (
	SELECT DISTINCT ON (ra."id", btrim(item.value ->> 'id', E' \t\n\r\f\v'))
		ra."id" AS "artifact_id",
		btrim(item.value ->> 'id', E' \t\n\r\f\v') AS "finding_id",
		btrim(replace(replace(item.value ->> 'detail', E'\r\n', E'\n'), E'\r', E'\n'), E' \t\n\r\f\v') AS "detail",
		item."ordinality" AS "pos"
	FROM "run_artifacts" AS ra
	CROSS JOIN LATERAL jsonb_array_elements(ra."data_json" -> 'findings') WITH ORDINALITY AS item(value, "ordinality")
	WHERE ra."kind" = 'review-findings'
		AND jsonb_typeof(ra."data_json") = 'object'
		AND jsonb_typeof(ra."data_json" -> 'findings') = 'array'
		AND jsonb_typeof(item.value) = 'object'
		AND jsonb_typeof(item.value -> 'id') = 'string'
		AND jsonb_typeof(item.value -> 'detail') = 'string'
		AND btrim(item.value ->> 'id', E' \t\n\r\f\v') <> ''
		AND btrim(replace(replace(item.value ->> 'detail', E'\r\n', E'\n'), E'\r', E'\n'), E' \t\n\r\f\v') <> ''
	ORDER BY ra."id", btrim(item.value ->> 'id', E' \t\n\r\f\v'), item."ordinality"
) AS deduped
ON CONFLICT ("artifact_id", "finding_id") DO NOTHING;