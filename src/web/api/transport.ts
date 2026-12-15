import { z } from "zod";
import { now } from "../../lib/time.ts";
import { copy } from "../copy/purchase.ts";

const problem = z.object({ code: z.string(), title: z.string(), unavailableSeats: z.array(z.string()).optional() });
export class HttpProblem extends Error {
  readonly code: string;
  readonly unavailableSeats: string[];
  constructor(code: string, title: string, seats: string[] = []) {
    super(title);
    this.code = code;
    this.unavailableSeats = seats;
  }
}

export function retryDelayMs(header: string | null, time: number, fraction: number) {
  const seconds = header !== null && /^\d+$/.test(header) ? Number(header) : undefined;
  const value = seconds === undefined ? Date.parse(header ?? "") - time : seconds * 1000;
  const base = Number.isFinite(value) ? Math.max(0, value) : 1000;
  return base + 1 + Math.floor(fraction * Math.min(1000, Math.max(100, base * 0.2)));
}

function wait(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function apiFetch(input: string | URL | Request, init?: RequestInit) {
  const request = new Request(input, init);
  const repeatable = request.method === "GET" || request.headers.has("Idempotency-Key");
  let response = await fetch(request.clone());
  for (let count = 0; repeatable && count < 2 && (response.status === 429 || response.status === 503); count++) {
    const delay = retryDelayMs(response.headers.get("Retry-After"), now().getTime(), Math.random());
    // コピーの有効期限を超える指示は自動再送しない。巨大なタイマーの繰り上がりも避ける。
    if (delay > 300_000) break;
    await response.body?.cancel();
    await wait(delay, request.signal);
    response = await fetch(request.clone());
  }
  if (response.ok) return response;
  const parsed = problem.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new HttpProblem("invalid_response", copy.invalidResponse);
  throw new HttpProblem(parsed.data.code, parsed.data.title, parsed.data.unavailableSeats);
}
export function messageOf(error: unknown) {
  return error instanceof HttpProblem ? error.message : copy.offline;
}
