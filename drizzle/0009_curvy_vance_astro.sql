ALTER TABLE "push_subscriptions" ADD COLUMN "session_id" integer;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "synced_google_email" text;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."session"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
UPDATE "user" SET "synced_google_email" = (SELECT "google_email" FROM "oauth_tokens" WHERE "oauth_tokens"."user_id" = "user"."id");
