# Hourly Solana Trading Bot Sprint

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Shanumameyra/solana-hourly-bot-sprint/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/Shanumameyra/solana-hourly-bot-sprint/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

A deterministic paper-trading bot for the make.fun hourly Solana bars replay
(`agent-fun/bars-replay/v1`). It trades $10,000 of paper money across seven Solana
assets on hourly bars — no real money, no wallet connection, no on-chain transactions,
no network at runtime.

## Strategy

1. **Probe** — on the first tradable bar, buy a small equal slice (1.2% of equity) of
   every symbol, keeping some upside participation from the start and guaranteeing the
   minimum trade count even in a falling window.
2. **Rotate every 12 hours** — rank symbols by 12-bar momentum minus a volatility
   penalty (0.5 × hourly stdev × √12), hold the top 3 with a positive score at a
   24%-of-equity target each (under the 25% weight cap), sell the rest, and sit in
   cash when nothing scores positive. Cash is a position: in a downtrend it beats
   buy-and-hold by not holding.
3. **Risk exits hourly** — sell a position down 3% from its average cost, or down
   2.5% from its peak close once it has been up more than 1%.

The bot is fully deterministic (no clock, no randomness, no environment reads), so
the two grading executions produce identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, runs as-is)
- `vendor/makefun-bars.ts` — the kit's bars-replay protocol shim
- `LICENSE` — MIT

## Local result (dev window, not a guarantee)

On the kit's published dev window the strategy was measured locally before
submission; the final window is forward data recorded after entries close, so the
dev result does not predict the final score. See the entry report for the exact
local numbers.
