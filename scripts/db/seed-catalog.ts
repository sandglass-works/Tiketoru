import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Database, Transaction } from "../../src/db/connection.ts";
import { events, performances, ticketTypes, venues, venueSections } from "../../src/db/schema/catalog.ts";
import { MAX_SECTION_SEATS } from "../../src/domain/inventory-layout.ts";
import { TICKET_KINDS } from "../../src/domain/statuses.ts";
import { now } from "../../src/lib/time.ts";

const samples = {
  reserved: { id: "00000000-0000-4000-8000-000000000001", name: "指定席のサンプル公演", priceYen: 5000 },
  general: { id: "00000000-0000-4000-8000-000000000002", name: "自由席のサンプル公演", priceYen: 3000 },
} as const;
const reservedSeats = 50_000;

async function insertSeats(tx: Transaction, venueId: string, performanceId: string, ticketTypeId: string) {
  const sections = Array.from({ length: Math.ceil(reservedSeats / MAX_SECTION_SEATS) }, (_, i) => ({
    venueId,
    sortOrder: i,
    name: `第${i + 1}区画`,
  }));
  await tx.insert(venueSections).values(sections);
  // 席の生成と日程への紐付けを DB 内でまとめ、5万個の UUID を往復させない。
  await tx.execute(sql`
    WITH inserted AS (
      INSERT INTO seats (section_id, name, sort_order)
      SELECT s.id, '指定席 ' || n, n
      FROM generate_series(1, ${reservedSeats}::int) AS n
      JOIN venue_sections AS s ON s.venue_id = ${venueId} AND s.sort_order = (n - 1) / ${MAX_SECTION_SEATS}::int
      RETURNING id
    )
    INSERT INTO performance_seats (performance_id, seat_id, ticket_type_id)
    SELECT ${performanceId}, id, ${ticketTypeId} FROM inserted
  `);
}

export function seedCatalog(db: Database, selectedKind?: (typeof TICKET_KINDS)[number]) {
  return db.transaction(async (tx) => {
    // 常に同じ順序で公演 ID を確保する。同時投入では先のトランザクションの確定を待つ。
    for (const kind of selectedKind ? [selectedKind] : TICKET_KINDS) {
      const sample = samples[kind];
      const inserted = await tx
        .insert(events)
        .values({ id: sample.id, name: sample.name })
        .onConflictDoNothing({ target: events.id })
        .returning({ id: events.id });
      if (inserted.length === 0) continue;

      const venueId = randomUUID();
      const performanceId = randomUUID();
      const ticketTypeId = randomUUID();
      const saleStartsAt = now();
      const day = 24 * 60 * 60 * 1000;
      const saleEndsAt = new Date(saleStartsAt.getTime() + 30 * day);
      const startsAt = new Date(saleEndsAt.getTime() + day);
      await tx.insert(venues).values({ id: venueId, name: "サンプル会場" });
      await tx.insert(performances).values({
        id: performanceId,
        eventId: sample.id,
        venueId,
        startsAt,
        saleStartsAt,
        saleEndsAt,
        status: "on_sale",
        perAccountLimit: 4,
        admissionPerSecond: 200,
        maxActiveShoppers: 3000,
      });
      const stock = kind === "general" ? { quota: 5000, sold: 0 } : {};
      await tx
        .insert(ticketTypes)
        .values({ id: ticketTypeId, performanceId, kind, priceYen: sample.priceYen, ...stock });
      if (kind === "reserved") await insertSeats(tx, venueId, performanceId, ticketTypeId);
    }
  });
}
