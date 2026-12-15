import { hc } from "hono/client";
import { z } from "zod";
import type { AppType } from "../../worker/index.ts";
import { apiFetch, HttpProblem } from "./transport.ts";

import { createRequest } from "./request.ts";

const api = hc<AppType>(location.origin, { fetch: apiFetch }).api;
const performances = api.performances[":performanceId"];
const orders = api.orders[":orderId"];
const hold = z.object({
  holdId: z.string(),
  expiresAt: z.iso.datetime(),
  totalYen: z.number(),
  items: z.array(z.object({ seatId: z.string().optional(), ticketTypeId: z.string(), priceYen: z.number() })),
});
const payment = z.object({
  orderId: z.uuid(),
  expiresAt: z.iso.datetime(),
  nextAction: z.url({ protocol: /^https$/ }).optional(),
});
const seatView = z.object({
  availableSeats: z.array(z.string()),
  seats: z.array(z.object({ seatId: z.string(), name: z.string(), priceYen: z.number() })),
});
export const receiptSchema = hold.extend({ seatLabels: z.array(z.string()).optional() });
export type Receipt = z.infer<typeof receiptSchema>;

function options(signal?: AbortSignal) {
  return { init: { signal } };
}
const headers = (key: string) => ({ headers: { "Idempotency-Key": key } });
export const shoppingSlot = (member: string, performance: string) => "purchase:shopping:" + member + ":" + performance;
export const buyerApi = {
  events: async (signal: AbortSignal) => (await api.events.$get({}, options(signal))).json(),
  event: async (eventId: string, signal: AbortSignal) =>
    (await api.events[":eventId"].$get({ param: { eventId } }, options(signal))).json(),
  date: async (performanceId: string, signal: AbortSignal) =>
    (await performances.$get({ param: { performanceId } }, options(signal))).json(),
  async member(signal: AbortSignal) {
    try {
      return await (await api.me.$get({}, options(signal))).json();
    } catch (error) {
      if (error instanceof HttpProblem && error.code === "unauthenticated") return null;
      throw error;
    }
  },
  challenge: async (signal: AbortSignal) => (await api.auth.challenge.$get({}, options(signal))).json(),
  code: (email: string, turnstileToken: string) => api.auth["login-codes"].$post({ json: { email, turnstileToken } }),
  login: (email: string, code: string) => api.auth.sessions.$post({ json: { email, code } }),
  logout: () => api.auth.sessions.current.$delete({}, { headers: { "Content-Type": "application/json" } }),
  join: (scope: string, performanceId: string, turnstileToken: string) =>
    createRequest(
      scope + ":queue:" + performanceId,
      (key, proof) =>
        performances.queue.$post({ param: { performanceId }, json: { turnstileToken: proof } }, headers(key)),
      turnstileToken,
    ),
  queue: async (performanceId: string, signal: AbortSignal) =>
    (await performances.queue.$get({ param: { performanceId } }, options(signal))).json(),
  start: (scope: string, performanceId: string) =>
    createRequest(scope + ":start:" + performanceId, (key) =>
      performances.shopping.$post({ param: { performanceId }, json: {} }, headers(key)),
    ),
  sections: async (performanceId: string, signal: AbortSignal) =>
    (await performances.sections.$get({ param: { performanceId } }, options(signal))).json(),
  seats: async (performanceId: string, sectionId: string, signal: AbortSignal) =>
    seatView.parse(
      await (
        await performances.sections[":sectionId"].seats.$get({ param: { performanceId, sectionId } }, options(signal))
      ).json(),
    ),
  hold: (
    scope: string,
    performanceId: string,
    selection: { seats: string[] } | { ticketTypeId: string; quantity: number },
  ) =>
    createRequest(scope + ":hold:" + performanceId + ":" + JSON.stringify(selection), async (key) =>
      hold.parse(
        await (await performances.holds.$post({ param: { performanceId }, json: selection }, headers(key))).json(),
      ),
    ),
  release: (holdId: string) =>
    api.holds[":holdId"].$delete({ param: { holdId } }, { headers: { "Content-Type": "application/json" } }),
  pay: (holdId: string) =>
    createRequest("pay:" + holdId, async (key) =>
      payment.parse(await (await api.orders.$post({ json: { holdId } }, headers(key))).json()),
    ),
  order: async (orderId: string, signal: AbortSignal) =>
    (await orders.$get({ param: { orderId } }, options(signal))).json(),
  retryPayment: (orderId: string) =>
    createRequest("payment:" + orderId, async (key) =>
      payment.parse(await (await orders.payments.$post({ param: { orderId }, json: {} }, headers(key))).json()),
    ),
  cancel: (orderId: string) =>
    orders.cancel.$post({ param: { orderId } }, { headers: { "Content-Type": "application/json" } }),
  tickets: async (signal: AbortSignal) => (await api.me.tickets.$get({}, options(signal))).json(),
  ticket: async (ticketId: string, signal: AbortSignal) =>
    (await api.tickets[":ticketId"].$get({ param: { ticketId } }, options(signal))).json(),
};
