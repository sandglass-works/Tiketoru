import { expect } from "vitest";
import { dbTest } from "./fixture.ts";

dbTest("同じ公演の同じ席を2回登録すると一意制約に当たる", async ({ db }) => {
  const insert = "INSERT INTO sample_reservations (performance_id, seat_id) VALUES ($1, $2)";
  await db.query(insert, [1, 1]);
  await expect(db.query(insert, [1, 1])).rejects.toMatchObject({ code: "23505" });
  await db.query(insert, [2, 1]);
  const result = await db.query("SELECT seat_id FROM sample_reservations");
  expect(result.rowCount).toBe(2);
});
