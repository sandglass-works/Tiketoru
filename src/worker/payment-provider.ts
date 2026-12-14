import { exports } from "cloudflare:workers";
import type { MockPayment } from "../durable/mock-payment.ts";
import type { ProviderGate } from "../durable/provider-gate.ts";
import { mockTransport } from "../payments/mock-transport.ts";
import { guardedProvider, PaymentUnavailable, type PaymentService } from "../payments/provider.ts";
import type { PaymentBindings } from "../payments/settings.ts";

export interface PaymentExports {
  ProviderGate: Pick<DurableObjectNamespace<ProviderGate>, "getByName">;
  MockPayment?: Pick<DurableObjectNamespace<MockPayment>, "getByName">;
}

/** #33 の注文・通知と #34 の照合・返金が使う決済口。DO は同じ Worker の loopback 束縛で呼ぶ。 */
export function paymentProvider(
  env: PaymentBindings,
  ctx: Pick<ExecutionContext, "waitUntil">,
  namespaces: PaymentExports = exports,
): PaymentService {
  const mock = namespaces.MockPayment;
  if (!mock || !env.MOCK_PAYMENT_OPTIONS || !env.MOCK_WEBHOOK_SECRET) throw new PaymentUnavailable();
  return {
    name: "mock",
    signatureHeader: "Mock-Signature",
    ...guardedProvider(
      namespaces.ProviderGate.getByName("mock"),
      mockTransport(mock, env.MOCK_PAYMENT_OPTIONS, env.MOCK_WEBHOOK_SECRET),
      (work) => ctx.waitUntil(work),
    ),
  };
}
