ALTER TABLE "exercises" ADD COLUMN "utc_offset_s" integer;--> statement-breakpoint
ALTER TABLE "profile" ADD COLUMN "earlier_zones" jsonb;--> statement-breakpoint
ALTER TABLE "sleep_sessions" ADD COLUMN "utc_offset_s" integer;