import { verifyMockNotification } from "./mock-webhook.ts";
import { PaymentUnavailable, type PaymentTransport } from "./provider.ts";
import { mockOptions } from "./settings.ts";

interface MockService {
  getByName(name: string): {
    claimRefund(paymentId: string, amountYen: number): Promise<boolean>;
    fetch(url: string, init: RequestInit): Promise<Response>;
  };
}

export function mockTransport(service: MockService, settings: string, secret: string): PaymentTransport {
  let options: ReturnType<typeof mockOptions.parse>;
  try {
    options = mockOptions.parse(JSON.parse(settings));
  } catch {
    throw new PaymentUnavailable();
  }
  return {
    async send(command, signal) {
      if (command.operation === "refund") {
        const claim = service.getByName("refund:" + command.refundId);
        if (!(await claim.claimRefund(command.paymentId, command.amountYen))) {
          return Response.json({ kind: "rejected", reason: "key_conflict" });
        }
        signal.throwIfAborted();
      }
      const response = await service.getByName(command.paymentId).fetch("https://mock.invalid/payment", {
        method: "POST",
        body: JSON.stringify({ command, options }),
        signal,
      });
      return response.status === 503 && response.headers.get("Mock-Acceptance") === "not-accepted" ? null : response;
    },
    verifyNotification: (body, signature) => verifyMockNotification(secret, body, signature),
  };
}
