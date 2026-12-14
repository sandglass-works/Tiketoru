import { z } from "zod";
import { PAYMENT_STATUSES, type PAYMENT_PROVIDERS } from "../domain/statuses.ts";
import { now } from "../lib/time.ts";

export const PAYMENT_DEADLINE_MS = 5000;
const RETRY_DELAY_MS = 100;
const id = z.uuid().toLowerCase();
const amountYen = z.int().nonnegative();
const reference = z.object({ paymentId: id });
const purchase = reference.extend({ amountYen });
const reimbursement = purchase.extend({ refundId: id });
export const commandSchema = z.discriminatedUnion("operation", [
  purchase.extend({ operation: z.literal("create") }),
  reference.extend({ operation: z.literal("cancel"), amountYen: amountYen.optional() }),
  reference.extend({ operation: z.literal("status"), refundId: id.optional() }),
  reimbursement.extend({ operation: z.literal("refund") }),
]);
export type PaymentCommand = z.infer<typeof commandSchema>;

const payment = purchase.extend({
  providerPaymentId: z.string().min(1),
  status: z.enum(PAYMENT_STATUSES).exclude(["unknown"]),
});
export const notificationSchema = payment.extend({ providerEventId: z.string().min(1) });
export type PaymentNotification = z.infer<typeof notificationSchema>;

const replySchema = z.discriminatedUnion("kind", [
  payment.extend({ kind: z.literal("payment"), nextAction: z.string().optional() }),
  reimbursement.extend({ kind: z.literal("refund"), providerRefundId: z.string().min(1) }),
  z.object({ kind: z.literal("rejected"), reason: z.enum(["key_conflict", "not_found", "not_refundable"]) }),
]);
export type ProviderReply = z.infer<typeof replySchema>;
type UnknownResult = { kind: "unknown"; reason: "deadline" | "connection" | "invalid_response" };
type Result = ProviderReply | UnknownResult;

function matchesCommand(command: PaymentCommand, result: ProviderReply) {
  if (result.kind === "rejected") return true;
  if (result.paymentId !== command.paymentId) return false;
  if ("amountYen" in command && command.amountYen !== undefined && command.amountYen !== result.amountYen) return false;
  if ("refundId" in command && command.refundId)
    return result.kind === "refund" && result.refundId === command.refundId;
  return result.kind === "payment";
}

export interface PaymentService extends PaymentProvider {
  name: (typeof PAYMENT_PROVIDERS)[number];
  signatureHeader: string;
}

export interface PaymentProvider {
  create(input: z.infer<typeof purchase>): Promise<Result>;
  /** 金額を渡す照合では、作成前でも同じキーの後着の課金を防げるときだけ取り消し済みを返す。 */
  cancel(paymentId: string, amountYen?: number): Promise<Result>;
  /** 作成時の応答を失っても手元の ID で照合する。返金には同じ refundId も添える。 */
  status(paymentId: string, refundId?: string): Promise<Result>;
  refund(input: z.infer<typeof reimbursement>): Promise<Result>;
  verifyNotification(body: string, signature: string | null): Promise<PaymentNotification | null>;
}

/** 枠不足・未受付が確定。API の入口で503と Retry-After に変換する。 */
export class PaymentUnavailable extends Error {
  constructor() {
    super("決済を受け付けられません。時間をおいて再度お試しください");
  }
}

interface Gate {
  acquire(expiresAt: number): Promise<string | null>;
  release(lease: string): Promise<void>;
}

export interface PaymentTransport {
  // 未受付が確定した一時失敗を null で返す。HTTP の状態番号だけからは判定しない。
  send(command: PaymentCommand, signal: AbortSignal): Promise<Response | null>;
  verifyNotification: PaymentProvider["verifyNotification"];
}

/** RPC のように signal を取らない待ちにも、本文受信と同じ総締切を効かせる。 */
function beforeDeadline<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error("決済の締切を超えました"));
    signal.addEventListener("abort", stop, { once: true });
    void run()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", stop));
  });
}

export function guardedProvider(
  gate: Gate,
  transport: PaymentTransport,
  defer: (work: Promise<void>) => void,
): PaymentProvider {
  async function call(input: PaymentCommand): Promise<Result> {
    const command = commandSchema.parse(input);
    const deadline = now().getTime() + PAYMENT_DEADLINE_MS;
    const signal = AbortSignal.timeout(PAYMENT_DEADLINE_MS);
    for (let attempt = 0; attempt < 2; attempt++) {
      let lease: string | null;
      try {
        lease = await beforeDeadline(signal, () => gate.acquire(deadline));
      } catch {
        throw new PaymentUnavailable();
      }
      if (!lease || signal.aborted || now().getTime() >= deadline) throw new PaymentUnavailable();
      try {
        const result = await beforeDeadline(signal, async (): Promise<Result | null> => {
          const response = await transport.send(command, signal);
          if (response === null) return null;
          if (!response.ok) return { kind: "unknown", reason: "invalid_response" };
          const raw: unknown = await response.json();
          const reply = replySchema.safeParse(raw);
          if (!reply.success || !matchesCommand(command, reply.data))
            return { kind: "unknown", reason: "invalid_response" };
          return reply.data;
        });
        if (result !== null) return result;
      } catch (error) {
        return {
          kind: "unknown",
          reason: signal.aborted ? "deadline" : error instanceof SyntaxError ? "invalid_response" : "connection",
        };
      } finally {
        // 応答後も解放を完了させる。解放の通信が失われた場合は DO 側の期限で戻る。
        defer(Promise.resolve().then(() => gate.release(lease)));
      }
      if (attempt === 0 && deadline - now().getTime() > RETRY_DELAY_MS) {
        try {
          await beforeDeadline(signal, () => new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS)));
        } catch {
          throw new PaymentUnavailable();
        }
      } else break;
    }
    throw new PaymentUnavailable();
  }
  return {
    create: (input) => call({ ...input, operation: "create" }),
    cancel: (paymentId, amountYen) => call({ operation: "cancel", paymentId, amountYen }),
    status: (paymentId, refundId) => call({ operation: "status", paymentId, refundId }),
    refund: (input) => call({ ...input, operation: "refund" }),
    verifyNotification: transport.verifyNotification,
  };
}
