import http from "k6/http";
import exec from "k6/execution";
import { Counter, Rate, Trend } from "k6/metrics";
import { fail, sleep } from "k6";
import { arrivalPlan } from "./arrivals.ts";

// Node が専用 DB に用意した、実行ごとの日程と会員。各反復は1人分の Cookie だけを持つ。
const trial = JSON.parse(open(__ENV.TRIAL_FILE));
const arrivals = arrivalPlan(trial.rate, trial.seconds);
const origin = "http://127.0.0.1:" + trial.port;
const base = "/performances/" + trial.performanceId;
const results = new Counter("trial_results");
const failures = new Counter("trial_failures");
const confirmedAfterOrder = new Trend("confirmed_after_order_ms", true);
const unexpected = new Rate("unexpected_5xx");

/** @public k6 が試験の実行方式と合格条件を読む。 */
export const options = {
  scenarios: {
    sale: {
      executor: "constant-arrival-rate",
      rate: trial.rate,
      timeUnit: "1s",
      duration: arrivals.durationMs + "ms",
      preAllocatedVUs: arrivals.preAllocatedVUs,
      gracefulStop: "90s",
    },
  },
  thresholds: { dropped_iterations: ["count==0"], unexpected_5xx: ["rate<0.001"], trial_failures: ["count==0"] },
  summaryTrendStats: ["med", "p(95)", "p(99)"],
  systemTags: ["name", "method", "status", "scenario", "expected_response"],
  maxRedirects: 0,
};

/** @public k6 が到着1人につき1回呼ぶ。 */
export default function () {
  failures.add(0);
  try {
    runBuyer();
  } catch (error) {
    failures.add(1);
    throw error;
  }
}

function runBuyer() {
  const i = exec.scenario.iterationInTest;
  const token = trial.tokens[i];
  if (!token) fail("試験用の会員が足りません");
  const cookies = { "__Host-session": token };
  function call(name, path, method, body, allowed) {
    const res = http.request(method, origin + "/api" + path, body ? JSON.stringify(body) : null, {
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "Idempotency-Key": crypto.randomUUID(),
        Cookie: Object.entries(cookies)
          .map(([k, v]) => k + "=" + v)
          .join("; "),
      },
      tags: { name },
      jar: new http.CookieJar(),
      redirects: 0,
      timeout: "8s",
      responseCallback: http.expectedStatuses(...allowed),
    });
    for (const [k, values] of Object.entries(res.cookies)) cookies[k] = values[0].value;
    unexpected.add(res.status >= 500 && !allowed.includes(res.status));
    if (!allowed.includes(res.status)) fail(name + " が想定外の HTTP " + res.status);
    return res;
  }

  const queue = base + "/queue";
  const join = () => call("待合室の参加", queue, "POST", { turnstileToken: "trial" }, [201]);
  join();
  if (trial.scenario === "s9") {
    const key = "__Host-queue-" + trial.performanceId;
    const first = cookies[key];
    join();
    if (!first || cookies[key] !== first) fail("同じ会員に別の整理券が発行されました");
    cookies[key] = "invalid";
    call("整理券の検証", queue, "GET", null, [401]);
    cookies[key] = first;
    // このシナリオ専用の会員上限は毎分6件。少数の要求で実際の束縛を確認する。
    for (let n = 0; n < 8; n++) {
      const res = call("会員の流量制限", "/me", "GET", null, [200, 429]);
      if (res.status === 429 && res.json("code") === "rate_limited") {
        results.add(1, { outcome: "limited" });
        return;
      }
    }
    fail("会員の流量制限を検出できませんでした");
  }
  const until = Date.now() + 60_000;
  for (;;) {
    const poll = call("待合室の問い合わせ", queue, "GET", null, [200, 503]);
    if (poll.status === 200 && poll.json("state") === "admitted") break;
    if (Date.now() >= until) fail("入場待ちが制限時間を超えました");
    const wait = poll.status === 503 ? Number(poll.headers["Retry-After"]) : Number(poll.json("pollAfterMs")) / 1000;
    if (!Number.isFinite(wait) || wait <= 0) fail("次の問い合わせ間隔がありません");
    sleep(wait);
  }
  if (trial.scenario === "s2") {
    results.add(1, { outcome: "admitted" });
    return;
  }

  call("購入の開始", base + "/shopping", "POST", {}, [201]);
  const competing = trial.scenario === "s3";
  const seat = competing
    ? trial.seatIds[Math.floor(Math.random() * (i % 2 === 0 ? trial.hotSeats : trial.seatIds.length))]
    : trial.seatIds[i];
  const selection = trial.scenario === "s5" ? { ticketTypeId: trial.generalId, quantity: 1 } : { seats: [seat] };
  const held = call("仮押さえ", base + "/holds", "POST", selection, competing ? [201, 409] : [201]);
  if (held.status === 409) {
    const detail = held.json();
    if (
      detail.code !== "seat_taken" ||
      !detail.unavailableSeats.includes(seat) ||
      !Array.isArray(detail.availableSeats) ||
      detail.availableSeats.includes(seat)
    )
      fail("競合した席と空席の応答が矛盾しています");
    results.add(1, { outcome: "lost" });
    return;
  }
  const holdId = held.json("holdId");
  const down = trial.scenario === "s8-payment";
  const orderedAt = Date.now();
  const order = call("注文", "/orders", "POST", { holdId }, down ? [503] : [201]);
  if (down) {
    if (order.json("code") !== "unavailable") fail("模擬決済の停止を確認できません");
    results.add(1, { outcome: "unavailable" });
  } else {
    const orderId = order.json("orderId");
    if (!orderId) fail("発券と照合する注文がありません");
    results.add(1, { outcome: "ordered", orderId, seat: selection.seats ? seat : "general", buyer: String(i) });
    if (trial.scenario === "s5") {
      while (Date.now() - orderedAt < 45_000) {
        const view = call("注文の問い合わせ", "/orders/" + orderId, "GET", null, [200]);
        if (view.json("status") === "confirmed") {
          confirmedAfterOrder.add(Date.now() - orderedAt);
          return;
        }
        sleep(1);
      }
      fail("注文の確定を確認できませんでした");
    }
  }
}
