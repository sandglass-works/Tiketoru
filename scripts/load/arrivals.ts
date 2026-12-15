/** k6 が一定間隔で会員を送り出す時間と、事前に用意する VU 数。 */
export function arrivalPlan(rate: number, seconds: number) {
  // 終了時刻を最後の会員と次の到着の中間に置く。終了と同時に余分な反復が始まるのを防ぐ。
  const durationMs = seconds * 1000 - 500 / rate;
  // 決済停止時に測った反復の p95（9.48秒）を切り上げ、長い試験は全員が同時に待てる数を確保する。
  const preAllocatedVUs = rate * Math.max(10, seconds);
  return { durationMs, preAllocatedVUs };
}
