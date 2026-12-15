import { readFileSync } from "node:fs";
import { z } from "zod";
import { verifyTarget, type OpsTarget } from "./target.ts";

export async function connect(target: OpsTarget) {
  const origin = "http://localhost:" + target.port;
  const call = async (
    path: string,
    headers: Record<string, string>,
    body?: unknown,
    key: string = crypto.randomUUID(),
  ) => {
    const response = await fetch(origin + "/api" + path, {
      redirect: "error",
      signal: AbortSignal.timeout(30000),
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      headers: { ...headers, Origin: origin, "Content-Type": "application/json", "Idempotency-Key": key },
    });
    if (response.status === 503 && body === undefined && path.endsWith("/queue")) return response;
    const expected =
      body === undefined
        ? 200
        : path.startsWith("/staff/") || path === "/ops/arm"
          ? 204
          : path.startsWith("/ops/")
            ? 202
            : 201;
    if (response.status !== expected) throw new Error("運用の要求が失敗しました（HTTP " + response.status + "）");
    return response;
  };
  const identity = await call("/ops/target", {});
  verifyTarget(target, await identity.json());
  const token = z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/)
    .parse(readFileSync("scratch/ops/token", "utf8"));
  return {
    call,
    staff: (path: string, body?: unknown, key?: string) => call(path, { Authorization: "Bearer " + token }, body, key),
  };
}

export type Client = Awaited<ReturnType<typeof connect>>;
