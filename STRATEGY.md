# Strategy: Multi-Horizon Volatility-Normalized Trend Following with Drawdown Control

## Core Objective & Economic Constraints

Under the `btc-ledger/v1` scoring rule, an entry is ranked by:

```
score = floor(F * (1 - D))
```

where `F` is final BTC after liquidating all positions and `D` is the worst peak-to-trough drawdown across the 288-step (72-hour) 15-minute equity curve. Because each round-trip incurs **60 bps** of trading fees (`0.3%` buy + `0.3%` sell), every order must size at least **20%** of total holdings, and at least one filled trade is required for prize eligibility, the strategy is built around three principles:

1. **Zero churn in flat or noisy markets**: Stay in BTC cash unless a multi-hour directional trend exceeds both transaction costs and realized noise by a statistically meaningful margin.
2. **Asymmetric drawdown protection**: Because drawdown `D` penalizes the entire final BTC `F`, cut sudden shocks immediately, ratchet trailing stops tightly once gains accumulate, and throttle or halt new risk during live portfolio drawdowns.
3. **Exact ledger synchronization**: Mirror the harness's `BigInt` pBTC accounting (including next-open fill timing, 30 bps fee flooring, pending-buy BTC reservation, and missing-candle expiration) so position sizing never emits rejected orders.

## Signal Architecture

All indicators are causal, asset-agnostic, deterministic, and computed exclusively from incoming 15-minute OHLC candles in pBTC:

- **Multi-horizon EMAs**: Fast (8-bar / 2h), Mid (20-bar / 5h), Slow (40-bar / 10h), plus slope checks on `emaMid` and `emaSlow`.
- **Realized volatility (`sigma`)**: Rolling 24-bar (6h) sample standard deviation of 15-minute log returns, clamped to `[0.0020, 0.025]`.
- **Kaufman Efficiency Ratio (`er12`, `er32`, `er48`)**: Net displacement divided by total price path length, separating directional trends from oscillatory chop.
- **Cross-asset breadth**: Counts how many tracked assets simultaneously exhibit aligned fast (`12-bar`) or structural (`32-bar`) uptrends to distinguish broad altcoin/BTC rotation from isolated single-asset spikes.

## Entry Conditions

New positions are opened only after a 24-bar warmup, outside per-asset cooldowns, below the per-asset 3-round-trip turnover cap, before step 282 (leaving at least 90 minutes to clear fees), when portfolio drawdown is under `2.4%`, and when the current bar passes an intrabar shock / upper-wick exhaustion veto. Any of three regime-specific pathways can trigger an entry:

1. **Structural 8h Trend (`structural32`)**: Full EMA stack (`close > emaFast > emaMid > emaSlow`), rising `emaMid` and `emaSlow`, near or above the 32-bar Donchian high, positive 2h confirmation (`ret8`, `z8`), and volatility-normalized 8h return (`ret32`, `z32`, `er32`) with looser thresholds when cross-asset structural breadth `>= 2`.
2. **Steady 12h Trend (`steady48`)**: Broadly confirmed (`structBreadth >= 2`), full rising EMA stack, 48-bar Donchian breakout (`>= 99.8%` of prior 48-bar high), `ret48 >= 2.8%`, `z48 >= 2.05`, `er48 >= 0.32`, and bounded extension above `emaFast` (`<= 2.8 * sigma`) to avoid chasing blow-off tops.
3. **High-Velocity Broad Breakout (`fastBreakout`)**: Requires fast cross-asset breadth `>= 2`, breakout above the 32-bar high, `ret12 >= 1.5%`, `z12 >= 1.75`, `er12 >= 0.42`, and `ret8 >= 0.8%`.

When a recent realized loss or live portfolio drawdown (`>= 0.7%` or `>= 1.4%`) is present, entry z-score requirements increase (`+0.30` / `+0.65`) and position sizes are throttled (`0.75x` / `0.55x`).

## Volatility-Targeted Position Sizing

- Target allocation is scaled inversely with realized volatility (`0.0032 / sigma`, clamped to `[0.55, 1.25]`), starting from a base of `44%` when cross-asset breadth confirms (`maxTotalInvested = 92%`) or `30%` for an isolated single-asset trend (`maxTotalInvested = 45%`).
- Final integer `pct` is clamped to `[20, 55]` and checked against remaining unreserved BTC balance and total exposure headroom before emission.

## Exit & Drawdown Controls

Held positions are exited (`sell 100%`) immediately on any of four risk triggers:

1. **Flash-crash / shock exit**: 1-bar drop `<= -max(1.8%, 3.4 * sigma)` or 2-bar drop `<= -max(2.5%, 4.2 * sigma)`.
2. **Portfolio emergency guard**: Live portfolio drawdown `>= 2.4%` while the position is losing (`pnl < -0.5%`).
3. **Hard stop & profit-ratcheting trailing stop**: Initial hard stop `clamp(4.0 * sigma, 1.5%, 2.6%)` and trailing stop `clamp(5.2 * sigma, 2.0%, 3.6%)`. Once unrealized peak gain reaches `+2.8%` (or `+5.5%`), the trailing stop ratchets tighter to `3.8 * sigma` (or `3.0 * sigma`) and activates a `+0.3%` breakeven floor to lock gains and protect `peakEquity`.
4. **Structural trend breakdown**: After 6 bars held, exit if `emaFast < emaMid`, `close < emaMid`, and `ret8 < -0.6%`.

## End-of-Window & Compliance Discipline

- **Step 287 guard**: Never emit an order on step `>= 287` (the final step of a 288-step window cannot fill before auto-close), guaranteeing zero `after_end` rejections.
- **Minimum-trade compliance safeguard**: If a 288-step window is entirely bear or flat chop and zero trades have filled by step `285`, the bot places a single minimum-size (`20%`) buy on the lowest-volatility asset at step 285/286 so the entry satisfies the `>= 1` trade prize-eligibility bar with minimal fee and drawdown exposure (~12 bps round-trip drag on total equity).
