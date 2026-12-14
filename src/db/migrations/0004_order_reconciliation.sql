ALTER TABLE "orders" ADD COLUMN "cancel_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- この列の導入前に reconciling へ移すのは会員の取りやめだけ。
UPDATE "orders" SET "cancel_requested" = true WHERE "status" = 'reconciling';--> statement-breakpoint
CREATE INDEX "orders_awaiting_review" ON "orders" USING btree ("id") WHERE "orders"."status" in ('pending_payment', 'reconciling');--> statement-breakpoint
CREATE INDEX "outbox_unsent" ON "outbox" USING btree ("id") WHERE "outbox"."sent_at" is null;