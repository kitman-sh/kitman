CREATE TABLE "package_records" (
	"package_id" text NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"record_id" text NOT NULL,
	"deployed_json" jsonb NOT NULL,
	CONSTRAINT "package_records_kind_check" CHECK ("kind" IN ('schedule'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "package_records_key_uidx" ON "package_records" ("package_id","kind","key");--> statement-breakpoint
CREATE UNIQUE INDEX "package_records_record_uidx" ON "package_records" ("kind","record_id");--> statement-breakpoint
ALTER TABLE "package_records" ADD CONSTRAINT "package_records_package_id_packages_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "schedule_versions" ADD COLUMN "name" text;
