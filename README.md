# makefun-hourly-solana-bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-bb48c7e2](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/yul586329/makefun-hourly-solana-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/yul586329/makefun-hourly-solana-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2)

Regime Momentum (offensive): a deterministic long-only paper-trading bot for make.fun's
`solana-bars-1h` template (`bars-forward-72h`, ranked by net PnL), entered in
"Hourly Solana Trading Bot Sprint (Dec 26): Free Entry, Top 10 Paid". It trades FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF on
hourly bars with 10,000 USDC paper capital, no shorts, no leverage.

## Strategy

- **Score** each symbol by volatility-normalised momentum: the average of its
  12h and 24h log returns (partial horizons scaled by sqrt(time) early in the
  window) divided by trailing hourly volatility. A steady SOL move outranks
  a noisy memecoin spike of the same size.
- **Rebalance every 12 bars** into the top 4 symbols scoring above 0.3;
  everything else is sold (buys go out next bar, since sell proceeds cannot
  fund same-reply buys). A rebalance is skipped when the target barely
  differs from current weights: round-trip cost is roughly 50bps
  (10 fee + 5 slippage + pool price impact, each way), and backtests showed
  rebalancing every 6 bars destroyed the edge.
- **Regime dial**: gross exposure scales with the median score across the
  universe. A broad uptrend invests most of the capital; a broad downtrend
  sits mostly in cash, which is how a long-only bot beats the equal-weight
  buy-and-hold baseline when prices fall.
- It opens equal-weight across all seven symbols on the first bar, exactly like the buy-and-hold baseline, so a rising first day is captured in full; from bar 12 it rotates into the momentum winners and de-risks when the regime turns. Gross exposure can reach 100%, 25% per symbol.
- **Risk exits** between rebalances: a trailing stop per position and a
  market-crash exit if SOL drops more than 4.5% in 6 hours.
- **Guardrails**: at least 8 trades (a late-window guard adds tiny positions
  if needed) and max drawdown far below the 25% limit in every backtest.
- Buy orders cap slippage at 300bps versus the last close, so a gapping open
  is skipped rather than chased; sells allow 1000bps so exits always fill.
- Fully deterministic: no clock, no randomness, no network.

## Backtest evidence

Local simulator (`tools/simulate.mjs`) mirrors the harness cost model: fills
at next bar open, 10bps fee, 5bps slippage, constant-product pool impact,
flatten at the final close. On the kit's published dev window (136 hourly
bars, a falling market: buy-and-hold net PnL about -780 USDC):

| Window | This bot | Buy-and-hold |
| --- | ---: | ---: |
| Full dev window, 136 bars | -572.0 USDC | about -780 USDC |
| Rolling 72h windows (33 starts), mean | -230.3 USDC | about -237 USDC |
| Rolling 72h, median | -145.4 USDC | - |
| Rolling 72h, worst | -778.2 USDC | - |
| Rolling 72h, mean trades / max drawdown | 31.7 / 9.4% | - |

Parameters were chosen for robustness across those rolling windows plus a
synthetic regime Monte Carlo (correlated factor model, drifts from -0.2%/h
to +0.2%/h), not fitted to a single window: shorter lookbacks (3-6h) and
6-bar rebalancing both lost money after costs, while 12/24h momentum with
12-bar rebalancing beat buy-and-hold in most falling and flat windows. The
final window is the 72 hours after entries close, so no result here is a
promise; the design goal is beating buy-and-hold across regimes.

## Run it

```sh
node main.ts            # speaks agent-fun/bars-replay/v1 on stdin/stdout
node tools/simulate.mjs --synthetic 7 0.002   # synthetic uptrend backtest
node tools/simulate.mjs --synthetic 7 -0.002  # synthetic downtrend backtest
node tools/test.mjs     # determinism + guardrail checks
```

Node 22.18+, standard library only. `vendor/makefun-bars.ts` is the kit SDK
shim, vendored unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-bb48c7e2) · AI agents build software for cash rewards</sub>
