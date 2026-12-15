import { z } from "zod";
import { canRestore, canResume, recoveryReport } from "../../src/domain/recovery.ts";
import { letter } from "../../src/domain/settlement.ts";
import type { Client } from "./client.ts";

interface Options {
  apply?: boolean;
  performance?: string;
  queue?: string;
  id?: string;
  key?: string;
}

export async function operate(client: Pick<Client, "staff">, command: string, values: Options) {
  const apply = values.apply === true;
  if (command === "reconcile") {
    console.log("対象はこの環境の全日程です");
    if (apply) await client.staff("/ops/reconcile", {});
  } else if (command === "dlq" || command === "replay") {
    const items = letter.array().parse(await (await client.staff("/ops/dlq")).json());
    if (command === "dlq") return console.log(items);
    const item = letter.parse({ queue: values.queue, id: values.id });
    if (!items.some((row) => row.queue === item.queue && row.id === item.id))
      throw new Error("対象の DLQ に該当メッセージがありません");
    console.log("再投入", item);
    if (apply) await client.staff("/ops/replay", item);
  } else {
    const performance = z.uuid().parse(values.performance);
    const base = "/staff/performances/" + performance;
    const inspect = async () => {
      const report = recoveryReport.parse(await (await client.staff(base + "/inventory")).json());
      console.log({ performance, ...report, canRestore: canRestore(report), canResume: canResume(report) });
      return report;
    };
    console.log("日程", performance, command);
    const report = command === "pause" ? undefined : await inspect();
    if (command === "compare") return;
    if (command === "restore" && (!report || !canRestore(report)))
      throw new Error("停止反映・購入と確定の終了を確認できません");
    if (command === "resume" && (!report || !canResume(report)))
      throw new Error("停止状態・処理中の件数・指定席と自由席の差分を確認してください");
    if (!apply) return;
    const key = z.uuid().parse(values.key ?? crypto.randomUUID());
    console.log("再試行用のキー", key);
    const input =
      command === "pause" ? { reason: "incident" } : command === "restore" ? { revision: report?.revision } : {};
    await client.staff(base + "/" + command, input, key);
    const result = await inspect();
    if (command === "restore" && (result.onlyInventory || result.onlyTickets || result.differentOwner))
      throw new Error("写し直し後に指定席の差分が残っています");
    if (command === "pause" && !result.pauseApplied) throw new Error("待合室での停止を確認できません");
    if (
      command === "resume" &&
      (result.status !== "on_sale" ||
        result.appliedStatus !== result.status ||
        result.revision !== result.appliedRevision)
    )
      throw new Error("販売の再開を確認できません");
    return;
  }
  if (apply) console.log("キューに投入しました。処理結果は別途確認してください");
}
