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
  reference.extend({ kind: z.literal("absent") }),
  z.object({ kind: z.literal("rejected"), reason: z.enum(["key_conflict", "not_found", "not_refundable"]) }),
]);
export type ProviderReply = z.infer<typeof replySchema>;
type UnknownResult = { kind: "unknown"; reason: "deadline" | "connection" | "invalid_response" };
type Result = ProviderReply | UnknownResult;

function matchesCommand(command: PaymentCommand, result: ProviderReply) {
  if (result.kind === "rejected") return true;
  if (result.paymentId !== command.paymentId) return false;
  if (result.kind === "absent")
    return command.operation === "cancel" || (command.operation === "status" && !command.refundId);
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
  verifyNotification(body: string, signature: string | null): Promise<PaymentNotification | "ignored" | null>;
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

export type PaymentRequest = <T>(run: () => Promise<T>) => Promise<T>;

export interface ProviderOperations {
  execute(command: PaymentCommand, signal: AbortSignal, request: PaymentRequest): Promise<Result>;
  verifyNotification: PaymentProvider["verifyNotification"];
}

export function guardedProvider(
  gate: Gate,
  transport: PaymentTransport | ProviderOperations,
  defer: (work: Promise<void>) => void,
): PaymentProvider {
  async function call(input: PaymentCommand): Promise<Result> {
    const command = commandSchema.parse(input);
    const deadline = now().getTime() + PAYMENT_DEADLINE_MS;
    const signal = AbortSignal.timeout(PAYMENT_DEADLINE_MS);
    let requests = 0;
    const request: PaymentRequest = async (run) => {
      let lease: string | null;
      try {
        lease = await beforeDeadline(signal, () => gate.acquire(deadline));
        // 同じ操作の続き（照会後の失効・返金）は、次のトークンを総締切まで待てる。
        while (!lease && requests > 0 && "execute" in transport && now().getTime() < deadline) {
          await beforeDeadline(signal, () => new Promise<void>((resolve) => setTimeout(resolve, RETRY_DELAY_MS)));
          lease = await beforeDeadline(signal, () => gate.acquire(deadline));
        }
      } catch {
        throw new PaymentUnavailable();
      }
      if (!lease || signal.aborted || now().getTime() >= deadline) throw new PaymentUnavailable();
      requests++;
      try {
        return await beforeDeadline(signal, run);
      } finally {
        defer(Promise.resolve().then(() => gate.release(lease)));
      }
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const result =
          "execute" in transport
            ? await beforeDeadline(signal, () => transport.execute(command, signal, request))
            : await request(async () => {
                const response = await transport.send(command, signal);
                if (response === null) return null;
                if (!response.ok) return { kind: "unknown", reason: "invalid_response" } as const;
                const raw: unknown = await response.json();
                return replySchema.parse(raw);
              });
        if (result !== null) {
          if (result.kind === "unknown" || matchesCommand(command, result)) return result;
          return { kind: "unknown", reason: "invalid_response" };
        }
      } catch (error) {
        if (error instanceof PaymentUnavailable) throw error;
        return {
          kind: "unknown",
          reason: signal.aborted
            ? "deadline"
            : error instanceof SyntaxError || error instanceof z.ZodError
              ? "invalid_response"
              : "connection",
        };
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
