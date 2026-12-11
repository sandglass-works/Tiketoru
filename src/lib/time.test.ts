import { expect, it, vi } from "vitest";
import { jstDay, now } from "./time.ts";

it("UTC の時刻から日本の暦日の年越しを判定する", () => {
  expect(jstDay(new Date("2025-12-31T14:59:59.999Z"))).toBe("2025-12-31");
  expect(jstDay(new Date("2025-12-31T15:00:00Z"))).toBe("2026-01-01");
});

it("現在時刻を瞬間として返す", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    expect(now().toISOString()).toBe("2026-01-01T00:00:00.000Z");
  } finally {
    vi.useRealTimers();
  }
});
