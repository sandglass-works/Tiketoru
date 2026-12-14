import { isAllowed } from "../lib/collections.ts";

export const permissions = {
  shop: "席の選択と仮押さえ",
  readSelf: "本人照会",
  endSession: "現在のセッション終了",
  registerPerformance: "公演登録",
  pauseSales: "販売の一時停止",
  resumeSales: "販売の再開",
  refundOrder: "返金",
  recordEntry: "入場記録の送信",
} as const;

export type Permission = keyof typeof permissions;
export const staffPermissions = ["registerPerformance", "pauseSales", "resumeSales", "refundOrder"] as const;
const grants = {
  member: ["readSelf", "endSession", "shop"],
  staff: staffPermissions,
  gate: ["recordEntry"],
} as const satisfies Record<string, readonly Permission[]>;

export function can(
  actor: { role: keyof typeof grants; allowed?: readonly Permission[] },
  permission: Permission,
): boolean {
  return (
    isAllowed<Permission>(grants[actor.role], permission) &&
    (actor.allowed === undefined || actor.allowed.includes(permission))
  );
}
