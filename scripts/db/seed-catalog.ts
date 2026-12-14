import type { Database } from "../../src/db/connection.ts";
import { registerEvent, registerPerformance } from "../../src/db/register-catalog.ts";
import { TICKET_KINDS } from "../../src/domain/statuses.ts";
import { now } from "../../src/lib/time.ts";

const samples = {
  reserved: { id: "00000000-0000-4000-8000-000000000001", name: "指定席のサンプル公演", priceYen: 5000 },
  general: { id: "00000000-0000-4000-8000-000000000002", name: "自由席のサンプル公演", priceYen: 3000 },
} as const;
export function seedCatalog(db: Database, selectedKind?: (typeof TICKET_KINDS)[number]) {
  return db.transaction(async (tx) => {
    // 常に同じ順序で公演 ID を確保する。同時投入では先のトランザクションの確定を待つ。
    for (const kind of selectedKind ? [selectedKind] : TICKET_KINDS) {
      const sample = samples[kind];
      if (!(await registerEvent(tx, sample.name, sample.id))) continue;
      const saleStartsAt = now();
      const day = 24 * 60 * 60 * 1000;
      const saleEndsAt = new Date(saleStartsAt.getTime() + 30 * day);
      const startsAt = new Date(saleEndsAt.getTime() + day);
      await registerPerformance(tx, sample.id, {
        venue: "サンプル会場",
        startsAt,
        saleStartsAt,
        saleEndsAt,
        perAccountLimit: 4,
        admissionPerSecond: 200,
        maxActiveShoppers: 3000,
        ticketTypes: [{ kind, priceYen: sample.priceYen, capacity: kind === "reserved" ? 50_000 : 5000 }],
      });
    }
  });
}
