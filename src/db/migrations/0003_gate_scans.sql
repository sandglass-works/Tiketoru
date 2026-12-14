CREATE TABLE "gate_scans" (
	"device_id" text NOT NULL,
	"scan_id" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"ticket_id" uuid,
	"scanned_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"result" text NOT NULL,
	CONSTRAINT "gate_scans_device_id_scan_id_pk" PRIMARY KEY("device_id","scan_id"),
	CONSTRAINT "gate_scan_result" CHECK ("gate_scans"."result" IN ('accepted', 'duplicate', 'void', 'invalid'))
);
--> statement-breakpoint
ALTER TABLE "gate_scans" ADD CONSTRAINT "gate_scans_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gate_scans_ticket" ON "gate_scans" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "tickets_owner" ON "tickets" USING btree ("user_id");
--> statement-breakpoint
GRANT SELECT, INSERT ON gate_scans TO tiketoru_app;
