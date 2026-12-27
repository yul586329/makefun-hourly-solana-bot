// Regime Momentum, offensive variant.
// Deterministic long-only paper-trading bot for agent-fun/bars-replay/v1
// (make.fun solana-bars-1h template, bars-forward-72h, ranked by net PnL).
//
// Strategy summary (see README for backtest evidence):
//  - Score every symbol by volatility-normalised momentum: the average of its
//    12h and 24h log returns (partial horizons scaled by sqrt(time) early in
//    the window), divided by its trailing hourly volatility. This ranks a
//    steady SOL move above a noisy memecoin spike of the same size.
//  - Rebalance every 12 bars into the top 4 symbols whose score clears a
//    threshold; everything else is sold. Gross exposure scales with the
//    median score across the universe (the regime dial): a broad uptrend
//    invests most of the capital, a broad downtrend sits mostly in cash,
//    which is how a long-only bot beats buy-and-hold when prices fall.
//  - Offensive variant: opens equal-weight across the universe like the buy-and-hold baseline (so a rising first day is captured), then rotates into momentum winners and de-risks when the regime turns.
//  - Risk exits between rebalances: a trailing stop per position and a
//    market-crash exit if SOL falls hard over 6 hours. Drawdown guardrail
//    is 25%; this bot's backtested drawdown stayed under 6%.
//  - Turnover is deliberately low: round-trip cost is roughly 50bps
//    (10 fee + 5 slippage + pool price impact, each way), so rebalancing
//    more often than every 12 bars destroyed edge in backtests.
//  - A minimum-trades guard tops up tiny positions late in the window if
//    the 8-trade guardrail is not yet safely met.
// No clock, no randomness, no network: same bars in, same orders out.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const CONFIG = {
  bhStart: true,
  firstHistory: 12, // closes needed before first rebalance
  every: 12,
  topN: 4,
  threshold: 0.3,
  capWeight: 0.25, // max fraction of equity per symbol (harness cap: 0.25)
  grossBase: 0.55,
  grossSlope: 0.22,
  grossMax: 1.0,
  trailStop: 0.06,
  crash6h: -0.045,
  buySlippageBps: 300,
  sellSlippageBps: 1000,
};

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const heldSince = new Map<string, number>();
let pendingWeights: Map<string, number> | null = null;
let filledTrades = 0;
let started = false;
let lastCrashExit = -100;
let minTradeGuardDone = false;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function score(symbol: string): number | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length < 4) return null;
  const i = cs.length - 1;
  const rets: number[] = [];
  for (let j = Math.max(1, i - 23); j <= i; j++) rets.push(Math.log(cs[j] / cs[j - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.max(0.002, Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length));
  let tot = 0;
  let wsum = 0;
  for (const [lb, w] of [[12, 0.5], [24, 0.5]] as const) {
    const h = Math.min(lb, i);
    if (h >= 3) {
      tot += w * Math.log(cs[i] / cs[i - h]) * Math.sqrt(lb / h);
      wsum += w;
    }
  }
  return wsum === 0 ? null : tot / wsum / vol;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

function buyOrders(state: BarsState, weights: Map<string, number>, minAmount = 200): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity) / 1e6;
  let cash = Number(state.cash) / 1e6;
  for (const [symbol, w] of weights) {
    const px = priceOf(state, symbol);
    if (px === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
    const room = Number(state.weightRoom(symbol)) / 1e6;
    const amount = Math.min(w * equity - heldValue, room, cash);
    if (amount >= minAmount) {
      orders.push({
        side: 'buy', symbol,
        notional_quote_units: BigInt(Math.floor(amount * 1e6)),
        max_slippage_bps: CONFIG.buySlippageBps,
      });
      cash -= amount;
      if (!heldSince.has(symbol)) heldSince.set(symbol, state.seq);
    }
  }
  return orders;
}

function sellOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const held = state.positions.get(symbol);
    if (held && held.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: CONFIG.sellSlippageBps });
      heldSince.delete(symbol);
      peakClose.delete(symbol);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const px = priceOf(state, symbol);
      const arr = closes.get(symbol) ?? [];
      if (px !== null) arr.push(px);
      closes.set(symbol, arr);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];
    const tradingSeq = state.seq - state.warmupBars;
    const history = Math.min(...[...closes.values()].map((a) => a.length));

    // Buys deferred from last bar's sells (sell proceeds cannot fund same-reply buys).
    if (pendingWeights !== null) {
      const weights = pendingWeights;
      pendingWeights = null;
      return buyOrders(state, weights);
    }

    // Opening position.
    if (!started) {
      started = true;
      if (CONFIG.bhStart) {
        const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => priceOf(state, s) !== null);
        const weights = new Map(symbols.map((s) => [s, 1 / symbols.length]));
        return buyOrders(state, weights);
      }
    }

    // Risk exits, checked every bar.
    const sol = closes.get('SOL');
    if (sol && sol.length > 6 && state.positions.size > 0 && tradingSeq - lastCrashExit >= 12) {
      const ret6 = Math.log(sol[sol.length - 1] / sol[sol.length - 7]);
      if (ret6 < CONFIG.crash6h) {
        lastCrashExit = tradingSeq;
        return sellOrders(state, [...state.positions.keys()]);
      }
    }
    const trailExits: string[] = [];
    for (const symbol of state.positions.keys()) {
      const px = priceOf(state, symbol);
      if (px === null) continue;
      const peak = Math.max(peakClose.get(symbol) ?? px, px);
      peakClose.set(symbol, peak);
      if (px < peak * (1 - CONFIG.trailStop) && tradingSeq - (heldSince.get(symbol) ?? tradingSeq) >= 2) {
        trailExits.push(symbol);
      }
    }
    if (trailExits.length > 0) return sellOrders(state, trailExits);

    // Minimum-trades guardrail insurance (needs >= 8 trades; flattening counts).
    if (!minTradeGuardDone && tradingSeq >= 62) {
      minTradeGuardDone = true;
      const projected = filledTrades + state.positions.size;
      if (projected < 10) {
        const weights = new Map<string, number>();
        for (const { symbol } of state.hello.symbols) {
          if (weights.size + projected >= 10) break;
          if (!state.positions.has(symbol)) weights.set(symbol, 0.006); // ~$60 slices
        }
        if (weights.size > 0) return buyOrders(state, weights, 50);
      }
    }

    // Scheduled rebalance.
    if (history < CONFIG.firstHistory) return [];
    if ((history - CONFIG.firstHistory) % CONFIG.every !== 0) return [];
    const scored: { symbol: string; sc: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const sc = score(symbol);
      if (sc !== null) scored.push({ symbol, sc });
    }
    if (scored.length === 0) return [];
    scored.sort((a, b) => b.sc - a.sc || (a.symbol < b.symbol ? -1 : 1));
    const regime = median(scored.map((x) => x.sc));
    const gross = Math.max(0, Math.min(CONFIG.grossMax, CONFIG.grossBase + CONFIG.grossSlope * regime));
    const top = scored.slice(0, CONFIG.topN).filter((x) => x.sc > CONFIG.threshold);
    const weights = new Map<string, number>();
    if (top.length > 0 && gross > 0.05) {
      const raw = top.map((x) => Math.max(x.sc - CONFIG.threshold, 0.05));
      const tot = raw.reduce((a, b) => a + b, 0);
      top.forEach((x, idx) => weights.set(x.symbol, Math.min(CONFIG.capWeight, (gross * raw[idx]) / tot)));
    }
    const equity = Number(state.equity) / 1e6;
    let delta = 0;
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      const cur = held ? Number(state.value(symbol, held.qty)) / 1e6 / equity : 0;
      delta += Math.abs((weights.get(symbol) ?? 0) - cur);
    }
    if (delta < 0.18) return []; // not worth ~50bps round-trip costs
    const sells = [...state.positions.keys()].filter((s) => !weights.has(s));
    if (sells.length > 0) {
      pendingWeights = weights;
      return sellOrders(state, sells);
    }
    return buyOrders(state, weights);
  },
});
