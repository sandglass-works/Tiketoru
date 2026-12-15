import { afterEach, expect, it, vi } from "vitest";
import { operate } from "./commands.ts";
import { canRestore, canResume, recoveryReport } from "../../src/domain/recovery.ts";

const settled = {
  status: "paused",
  revision: 1,
  appliedStatus: "paused",
  appliedRevision: 1,
  pauseApplied: true,
  occupied: 0,
  openOrders: 0,
  unsettledPayments: 0,
  pendingChanges: 0,
  held: 0,
  generalMismatch: 0,
  onlyInventory: 0,
  onlyTickets: 0,
  differentOwner: 0,
  confirmedOrders: 1,
  issuedTickets: 1,
} as const;

it("新規入場の停止だけでは復元せず、処理中の注文・枠・未反映の変更も待つ", () => {
  expect(canRestore(settled)).toBe(true);
  for (const unsafe of [
    { status: "on_sale" as const },
    { pauseApplied: false },
    { appliedStatus: null },
    { appliedRevision: 2 },
    { occupied: 1 },
    { openOrders: 1 },
    { unsettledPayments: 1 },
    { pendingChanges: 1 },
    { held: 1 },
  ]) {
    expect(canRestore({ ...settled, ...unsafe })).toBe(false);
    expect(canResume({ ...settled, ...unsafe })).toBe(false);
  }
});

it("指定席と自由席のどのずれも再開を止め、取得漏れを0件と扱わない", () => {
  expect(canResume(settled)).toBe(true);
  for (const field of ["generalMismatch", "onlyInventory", "onlyTickets", "differentOwner"]) {
    expect(canResume({ ...settled, [field]: 1 })).toBe(false);
    expect(recoveryReport.safeParse({ ...settled, [field]: undefined }).success).toBe(false);
  }
  const missing = { ...settled, onlyTickets: 1 };
  expect(canRestore(missing)).toBe(true);
  expect(canResume({ ...settled, status: "closed" })).toBe(false);
});

afterEach(() => vi.restoreAllMocks());

it("下見では日程・復元条件・退避した ID だけを読み、変更を送らない", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const ref = { queue: "payments", id: "abc" };
  const staff = vi.fn(async (path: string, body?: unknown) => {
    if (body !== undefined) throw new Error("下見の書き込み");
    return Response.json(path === "/ops/dlq" ? [ref] : settled);
  });
  const performance = crypto.randomUUID();
  for (const action of ["pause", "restore", "resume", "compare"]) await operate({ staff }, action, { performance });
  await operate({ staff }, "reconcile", {});
  await operate({ staff }, "replay", ref);
  expect(staff).toHaveBeenCalledTimes(4);
  await expect(operate({ staff }, "replay", { ...ref, queue: "outbox", apply: true })).rejects.toThrow(
    "該当メッセージ",
  );
});

it("反映を指定しても未決着なら写さず、自由席の差があれば再開を送らない", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const performance = crypto.randomUUID();
  const staff = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...settled, openOrders: 1 }))
    .mockResolvedValueOnce(Response.json({ ...settled, generalMismatch: 1 }))
    .mockResolvedValueOnce(Response.json({ ...settled, occupied: null }));
  for (const command of ["restore", "resume", "restore"])
    await expect(operate({ staff }, command, { performance, apply: true })).rejects.toThrow();
  expect(staff.mock.calls).toEqual(Array(3).fill(["/staff/performances/" + performance + "/inventory"]));
});

it("写し直した後にも突き合わせ、差分が続いたら失敗する", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const performance = crypto.randomUUID(),
    key = crypto.randomUUID();
  const staff = vi.fn(async () => Response.json({ ...settled, onlyTickets: 1 }));
  await expect(operate({ staff }, "restore", { performance, key, apply: true })).rejects.toThrow("写し直し後");
  expect(staff).toHaveBeenNthCalledWith(2, "/staff/performances/" + performance + "/restore", { revision: 1 }, key);
  expect(staff).toHaveBeenCalledTimes(3);
});
