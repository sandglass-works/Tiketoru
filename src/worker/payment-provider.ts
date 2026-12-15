import { exports } from "cloudflare:workers";
import { stripeOperations } from "../payments/stripe.ts";
import { stripeRecords } from "../db/stripe-checkout.ts";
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
  env: PaymentBindings & { HYPERDRIVE?: { connectionString: string } },
  ctx: Pick<ExecutionContext, "waitUntil">,
  namespaces: PaymentExports = exports,
  name = env.PAYMENT_PROVIDER ?? "mock",
): PaymentService {
  if (name === "stripe") {
    const key = env.STRIPE_SECRET_KEY,
      secret = env.STRIPE_WEBHOOK_SECRET;
    const origin = URL.parse(env.STRIPE_RETURN_ORIGIN ?? "");
    const live = env.STRIPE_MODE === "live";
    if (
      (!live && env.STRIPE_MODE !== "sandbox") ||
      !key ||
      !(live ? /^(sk|rk)_live_/ : /^(sk|rk)_test_/).test(key) ||
      !secret ||
      !env.HYPERDRIVE ||
      origin?.protocol !== "https:" ||
      origin.username ||
      origin.password
    )
      throw new PaymentUnavailable();
    const operations = stripeOperations(
      { key, secret, origin: origin.origin, live },
      stripeRecords(env.HYPERDRIVE.connectionString),
    );
    return {
      name,
      signatureHeader: "Stripe-Signature",
      ...guardedProvider(namespaces.ProviderGate.getByName(name), operations, (work) => ctx.waitUntil(work)),
    };
  }
  if (name !== "mock") throw new PaymentUnavailable();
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
