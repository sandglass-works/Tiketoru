import { z } from "zod";
import { ApiError, type ApiBindings } from "./api.ts";

const verification = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  "error-codes": z.array(z.string()).optional(),
});

export async function verifyTurnstile(env: ApiBindings, token: string, action = env.TURNSTILE_ACTION, key?: string) {
  if (!env.TURNSTILE_SECRET || !env.TURNSTILE_HOSTNAME) throw new ApiError("unavailable");
  let result: z.infer<typeof verification>;
  try {
    const response = await (env.siteverify ?? fetch)("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({
        secret: env.TURNSTILE_SECRET,
        response: token,
        ...(key ? { idempotency_key: key } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("検証サービスが応答できません");
    result = verification.parse(await response.json());
  } catch {
    throw new ApiError("unavailable");
  }
  if (
    result["error-codes"]?.some((code) =>
      ["internal-error", "invalid-input-secret", "missing-input-secret"].includes(code),
    )
  )
    throw new ApiError("unavailable");
  if (!result.success || result.hostname !== env.TURNSTILE_HOSTNAME || (result.action ?? "") !== action)
    throw new ApiError("forbidden");
}
