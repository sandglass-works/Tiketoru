import { z } from "zod";
import { HttpProblem } from "./transport.ts";

const requestRecord = z.object({ key: z.uuid(), turnstileToken: z.string() });
function pendingRequest(saved: string | null, turnstileToken: string) {
  if (saved) {
    try {
      return requestRecord.parse(JSON.parse(saved));
    } catch {
      // キーだけの形式で保存されている操作も、元のキーで照会する。
      if (z.uuid().safeParse(saved).success) return { key: saved, turnstileToken };
    }
  }
  return { key: crypto.randomUUID(), turnstileToken };
}
export async function createRequest<T>(
  slot: string,
  send: (key: string, proof: string) => Promise<T>,
  turnstileToken = "",
) {
  // 訂正した入力は別の操作。応答が途切れたときは同じタブの再読み込み後も同じキーで結果を回収する。
  const name = "purchase:request:" + slot;
  const request = pendingRequest(sessionStorage.getItem(name), turnstileToken);
  sessionStorage.setItem(name, JSON.stringify(request));
  try {
    const result = await send(request.key, request.turnstileToken);
    sessionStorage.removeItem(name);
    return result;
  } catch (error) {
    if (error instanceof HttpProblem && !["rate_limited", "unavailable", "internal_error"].includes(error.code))
      sessionStorage.removeItem(name);
    throw error;
  }
}
