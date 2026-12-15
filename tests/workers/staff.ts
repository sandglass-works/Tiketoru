import { randomBytes } from "node:crypto";
import { env } from "cloudflare:workers";
import { tokenHash } from "../../src/db/member-auth.ts";
import { staffPermissions } from "../../src/domain/permissions.ts";
import type { ApiBindings } from "../../src/worker/api.ts";
import { sendRequest } from "./orders.ts";

export function staffCaller(allowed: readonly (typeof staffPermissions)[number][] = staffPermissions) {
  const staffId = crypto.randomUUID(),
    token = randomBytes(32).toString("base64url");
  const bindings = {
    ...env,
    STAFF_AUTH_MODE: "local",
    STAFF_GRANTS: JSON.stringify({ [staffId]: allowed }),
    STAFF_LOCAL_AUTH: JSON.stringify({ staffId, hash: tokenHash(token) }),
  };
  function post(
    path: string,
    body: unknown,
    key: string = crypto.randomUUID(),
    config: ApiBindings = bindings,
    headers?: Record<string, string>,
  ) {
    const origin = "https://example.com";
    return sendRequest(
      new Request(origin + "/api/staff" + path, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
          Authorization: "Bearer " + token,
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      config,
    );
  }
  function get(path: string) {
    return sendRequest(
      new Request("https://example.com/api/staff" + path, {
        headers: { Authorization: "Bearer " + token },
      }),
      bindings,
    );
  }
  return { staffId, bindings, post, get, authorization: "Bearer " + token };
}
