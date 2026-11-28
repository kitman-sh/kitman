CREATE TABLE "saved_view_stars" (
	"view_id" text,
	"user_id" text,
	"starred_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "saved_view_stars_pkey" PRIMARY KEY("view_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "saved_view_stars_user_idx" ON "saved_view_stars" ("user_id");--> statement-breakpoint
ALTER TABLE "saved_view_stars" ADD CONSTRAINT "saved_view_stars_view_id_saved_views_id_fkey" FOREIGN KEY ("view_id") REFERENCES "saved_views"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "saved_view_stars" ADD CONSTRAINT "saved_view_stars_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;