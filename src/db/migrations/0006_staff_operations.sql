CREATE TABLE "staff_operation_requests" (
	"staff_id" text NOT NULL,
	"key" text NOT NULL,
	"request_hash" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivery_id" text,
	CONSTRAINT "staff_operation_requests_staff_id_key_pk" PRIMARY KEY("staff_id","key")
);
--> statement-breakpoint
ALTER TABLE "performances" ADD COLUMN "sale_revision" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON staff_operation_requests TO tiketoru_app;
