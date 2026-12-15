import { z } from "zod";
import { cliArgs } from "../lib/args.ts";
import { operate } from "./commands.ts";
import { connect } from "./client.ts";
import { localTarget } from "./target.ts";
import { setupOps } from "./setup.ts";
import { drill, orderState } from "./drill.ts";

const usage = "pnpm ops setup|drill|dlq|replay|order|reconcile|compare|restore|pause|resume [--apply]（docs/ops.md）";
const option = { type: "string" } as const;
const { positionals, values } = cliArgs({
  usage,
  allowPositionals: true,
  options: { apply: { type: "boolean" }, performance: option, order: option, queue: option, id: option, key: option },
});

async function run() {
  const [command] = positionals;
  if (!command || positionals.length !== 1) throw new Error(usage);
  const allowed: Record<string, string[]> = {
    setup: ["apply"],
    drill: ["apply"],
    dlq: [],
    replay: ["queue", "id", "apply"],
    order: ["order"],
    reconcile: ["apply"],
    compare: ["performance"],
    pause: ["performance", "key", "apply"],
    resume: ["performance", "key", "apply"],
    restore: ["performance", "key", "apply"],
  };
  if (!Object.hasOwn(allowed, command) || Object.keys(values).some((name) => !allowed[command]?.includes(name)))
    throw new Error(usage);
  const { target, connectionString } = localTarget();
  console.log("対象", target);
  const apply = values.apply === true;
  if (!apply && allowed[command]?.includes("apply")) console.log("下見のみ。実行するには --apply を付けてください");
  if (command === "setup") {
    if (apply) setupOps();
    return;
  }
  const client = await connect(target);
  if (command === "drill") {
    if (apply) await drill(client, connectionString);
    return;
  }
  if (command === "order") {
    console.log(await orderState(connectionString, z.uuid().parse(values.order)));
    return;
  }
  await operate(client, command, values);
}

try {
  await run();
} catch (error) {
  if (error instanceof z.ZodError) console.error("引数か応答が不正です。", usage);
  else if (error instanceof Error && error.constructor === Error) console.error(error.message);
  else console.error("接続先・設定・処理結果を確認できません。docs/ops.md を確認してください");
  process.exitCode = 1;
}
