ALTER TABLE "events" DROP CONSTRAINT "events_source_kind_chk";
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_source_kind_chk" CHECK ("source_kind" IN ('manual','domain','webhook','schedule','message','result','parent','child'));
