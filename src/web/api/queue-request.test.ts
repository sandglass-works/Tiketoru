import { afterEach, expect, it, vi } from "vitest";
import { createRequest } from "./request.ts";

afterEach(() => vi.unstubAllGlobals());

it("待合室参加の応答が途切れた後、認証部品が更新されても同じキーと本人確認の値で回収する", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => values.set(name, value),
    removeItem: (name: string) => values.delete(name),
  });
  const attempts: { key: string; proof: string }[] = [];
  async function send(key: string, proof: string) {
    attempts.push({ key, proof });
    if (attempts.length === 1) throw new TypeError("応答が途切れました");
    return new Response(null, { status: 201 });
  }
  const slot = "member:queue:" + crypto.randomUUID();
  await expect(createRequest(slot, send, "first-proof")).rejects.toThrow();
  await createRequest(slot, send, "next-proof");
  expect(attempts[0]?.proof).toBe("first-proof");
  expect(attempts[1]).toEqual(attempts[0]);
  expect(values.size).toBe(0);
  await createRequest(slot, send, "new-entry");
  expect(attempts[2]?.key).not.toBe(attempts[0]?.key);
  expect(attempts[2]?.proof).toBe("new-entry");
});
