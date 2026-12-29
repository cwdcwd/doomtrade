/**
 * AlpacaExecutor — live/paper stock trading via the Alpaca Trade API.
 *
 * Wraps `@alpacahq/alpaca-trade-api` (v4) and adapts it to the unified
 * Executor interface. The SDK is imported dynamically so the package is
 * only required when this executor is actually used; if it is missing a
 * clear error is thrown on first use.
 *
 * The v4 SDK exposes a grouped client: `new Alpaca({ keyId, secret, paper })`
 * with `alpaca.trading.orders.{market,limit,stop,deleteOrderByOrderID}`,
 * `alpaca.trading.positions.getAllOpenPositions()` and
 * `alpaca.trading.account.getAccount()`. The constructor takes `secret`
 * (not `secretKey`) and there are no top-level submitOrder/cancelOrder/
 * getPositions/getAccount methods on the client.
 */

import type { Balance, Executor, OrderRequest, OrderResult, Position } from "./executor.js";

export interface AlpacaConfig {
  keyId: string;
  secretKey: string;
  /** Use Alpaca's paper-trading endpoint when true. */
  paper: boolean;
}

/**
 * Minimal structural types for the pieces of the Alpaca SDK we call.
 * Kept local so tsc doesn't need the package installed. Field names follow
 * the SDK's camelCase models (see node_modules/@alpacahq/alpaca-trade-api).
 */
interface AlpacaOrderResponse {
  id?: string;
  clientOrderId?: string;
  symbol?: string;
  side?: string;
  type?: string;
  qty?: string | null;
  filledAvgPrice?: string | null;
  status?: string;
  createdAt?: Date | string;
}

interface AlpacaPositionResponse {
  symbol: string;
  qty: string;
  avgEntryPrice: string;
  side: string;
  unrealizedPl?: string;
  marketValue?: string;
}

interface AlpacaAccountResponse {
  id?: string;
  cash?: string;
  equity?: string;
  createdAt?: Date | string;
}

interface AlpacaCommonOrderInput {
  symbol: string;
  side: "buy" | "sell";
  qty: number;
  timeInForce: "day";
  clientOrderId?: string;
}

interface AlpacaTradingClient {
  orders: {
    market(input: AlpacaCommonOrderInput): Promise<AlpacaOrderResponse>;
    limit(input: AlpacaCommonOrderInput & { limitPrice: number }): Promise<AlpacaOrderResponse>;
    stop(input: AlpacaCommonOrderInput & { stopPrice: number }): Promise<AlpacaOrderResponse>;
    deleteOrderByOrderID(req: { orderId: string }): Promise<void>;
  };
  positions: {
    getAllOpenPositions(): Promise<AlpacaPositionResponse[]>;
  };
  account: {
    getAccount(): Promise<AlpacaAccountResponse>;
  };
}

interface AlpacaSdk {
  Alpaca: new (options: { keyId: string; secret: string; paper: boolean }) => {
    trading: AlpacaTradingClient;
  };
}

/** Cache the dynamically imported SDK across instances. */
let sdkCache: AlpacaSdk | null = null;

async function loadSdk(): Promise<AlpacaSdk> {
  if (sdkCache) return sdkCache;
  try {
    // Dynamic import — the package is optional.
    // @ts-ignore — optional dependency, may not be installed
    const mod = (await import("@alpacahq/alpaca-trade-api")) as unknown;
    if (mod && typeof (mod as Record<string, unknown>).Alpaca === "function") {
      sdkCache = mod as AlpacaSdk;
      return sdkCache;
    }
  } catch {
    // fall through to the error below
  }
  throw new Error(
    "@alpacahq/alpaca-trade-api is not installed. " +
      "Install it with `npm install @alpacahq/alpaca-trade-api` to use AlpacaExecutor.",
  );
}

function toNum(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isNaN(n) ? null : n;
}

function toIso(value: Date | string | undefined): string {
  if (value === undefined) return new Date().toISOString();
  return value instanceof Date ? value.toISOString() : value;
}

/** Map Alpaca order status string to our OrderStatus. */
function mapStatus(raw: string): OrderResult["status"] {
  const s = raw.toLowerCase();
  if (s === "filled" || s === "partially_filled") return "filled";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (s === "rejected" || s === "expired") return "rejected";
  // new / accepted / pending_new / done_for_day etc.
  return "pending";
}

export class AlpacaExecutor implements Executor {
  readonly name: string;
  private client: AlpacaTradingClient | null = null;
  private readonly config: AlpacaConfig;

  constructor(config: AlpacaConfig) {
    if (!config.keyId || !config.secretKey) {
      throw new Error("AlpacaExecutor requires keyId and secretKey");
    }
    this.config = config;
    this.name = config.paper ? "alpaca-paper" : "alpaca-live";
  }

  /** Lazily create the underlying Alpaca trading client. */
  private async getClient(): Promise<AlpacaTradingClient> {
    if (this.client) return this.client;
    const sdk = await loadSdk();
    const alpaca = new sdk.Alpaca({
      keyId: this.config.keyId,
      secret: this.config.secretKey,
      paper: this.config.paper,
    });
    this.client = alpaca.trading;
    return this.client;
  }

  async placeOrder(order: OrderRequest): Promise<OrderResult> {
    if (order.quantity <= 0) {
      return this.reject(order, "Quantity must be positive");
    }
    if (order.orderType === "limit" && order.limitPrice == null) {
      return this.reject(order, "Limit orders require a limitPrice");
    }
    if (order.orderType === "stop" && order.stopPrice == null) {
      return this.reject(order, "Stop orders require a stopPrice");
    }

    const client = await this.getClient();
    const base: AlpacaCommonOrderInput = {
      symbol: order.symbol,
      side: order.side,
      qty: order.quantity,
      timeInForce: "day",
      clientOrderId: order.clientOrderId,
    };

    try {
      let resp: AlpacaOrderResponse;
      if (order.orderType === "limit") {
        resp = await client.orders.limit({ ...base, limitPrice: order.limitPrice! });
      } else if (order.orderType === "stop") {
        resp = await client.orders.stop({ ...base, stopPrice: order.stopPrice! });
      } else {
        resp = await client.orders.market(base);
      }
      const fillPrice = toNum(resp.filledAvgPrice);
      return {
        id: resp.id ?? "",
        clientOrderId: resp.clientOrderId ?? order.clientOrderId,
        symbol: resp.symbol ?? order.symbol,
        side: order.side,
        orderType: order.orderType,
        quantity: order.quantity,
        fillPrice,
        status: mapStatus(resp.status ?? "new"),
        fee: 0,
        realizedPnl: 0,
        timestamp: toIso(resp.createdAt),
      };
    } catch (err) {
      return this.reject(order, err instanceof Error ? err.message : String(err));
    }
  }

  async cancelOrder(id: string): Promise<boolean> {
    const client = await this.getClient();
    try {
      await client.orders.deleteOrderByOrderID({ orderId: id });
      return true;
    } catch {
      return false;
    }
  }

  async getPositions(): Promise<Position[]> {
    const client = await this.getClient();
    const raw = await client.positions.getAllOpenPositions();
    return raw.map((p) => ({
      symbol: p.symbol,
      quantity: Number(p.qty),
      avgEntryPrice: Number(p.avgEntryPrice),
      side: p.side === "short" ? "short" : "long",
      unrealizedPnl: toNum(p.unrealizedPl) ?? undefined,
      marketValue: toNum(p.marketValue) ?? undefined,
    }));
  }

  async getBalance(): Promise<Balance> {
    const client = await this.getClient();
    const acct = await client.account.getAccount();
    const cash = toNum(acct.cash) ?? 0;
    const equity = toNum(acct.equity) ?? cash;
    return {
      cash,
      equity,
      initialCash: cash, // Alpaca does not expose initial cash directly
      peakEquity: equity, // Alpaca does not expose peak equity directly
    };
  }

  private reject(order: OrderRequest, error: string): OrderResult {
    return {
      id: "",
      clientOrderId: order.clientOrderId,
      symbol: order.symbol,
      side: order.side,
      orderType: order.orderType,
      quantity: order.quantity,
      fillPrice: null,
      status: "rejected",
      fee: 0,
      realizedPnl: 0,
      error,
      timestamp: new Date().toISOString(),
    };
  }
}
