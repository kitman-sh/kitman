ALTER TABLE "run_files" ADD COLUMN "encoding" text;--> statement-breakpoint
ALTER TABLE "run_files" ADD COLUMN "content_bytes" bigint;--> statement-breakpoint
ALTER TABLE "run_files" ADD CONSTRAINT "run_files_encoding_check" CHECK (("encoding" IS NULL AND "content_bytes" IS NULL) OR ("encoding" = 'zstd' AND "content_bytes" >= 0));--> statement-breakpoint
UPDATE "workspace_storage" ws
SET
  "run_file_used_bytes" = COALESCE((
    SELECT SUM(rf."byte_size") FROM "run_files" rf
    WHERE rf."workspace_id" = ws."workspace_id" AND rf."purpose" = 'evidence' AND rf."status" = 'available'
  ), 0),
  "run_file_reserved_bytes" = COALESCE((
    SELECT SUM(rf."byte_size") FROM "run_files" rf
    WHERE rf."workspace_id" = ws."workspace_id" AND rf."purpose" = 'evidence' AND rf."status" = 'uploading'
  ), 0),
  "updated_at" = now();--> statement-breakpoint
UPDATE "storage_disposals" sd
SET "bytes" = 0
WHERE sd."purpose" = 'run_file' AND sd."bytes" > 0;