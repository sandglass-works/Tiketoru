ALTER TABLE "payments" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "lookup_after" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "first_submitted_at" timestamp with time zone;