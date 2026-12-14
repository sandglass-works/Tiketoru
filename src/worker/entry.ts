import { exports } from "cloudflare:workers";
import type { ApiBindings } from "./api.ts";
import app from "./index.ts";

/** @public 本番の Worker が公開する入口と DO。 */
export default {
  async fetch(request: Request, env: ApiBindings, ctx: ExecutionContext): Promise<Response> {
    return app.fetch(
      request,
      {
        ...env,
        shoppingRuntime: {
          shopper: (name) => exports.ShopperSession.getByName(name),
          cache: () => caches.open("seat-availability"),
        },
      },
      ctx,
    );
  },
};
/** @public cf がクラスを名前空間に束縛する。 */
export { ProviderGate } from "../durable/provider-gate.ts";
/** @public cf が会員ごとの購入状態を束縛する。 */
export { ShopperSession } from "../durable/shopper-session.ts";
/** @public cf が指定席の区画を束縛する。 */
export { SeatSection } from "../durable/seat-section.ts";
/** @public cf が自由席の分割を束縛する。 */
export { StockPool } from "../durable/stock-pool.ts";
