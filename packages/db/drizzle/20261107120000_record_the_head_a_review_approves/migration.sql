-- An approval approves the head it reviewed, never a later one.
ALTER TABLE "change_request_reviews" ADD COLUMN "head_commit_sha" text;
