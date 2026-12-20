// SPDX-License-Identifier: MIT
// Hourly Solana Trading Bot Sprint — paper-trading bot for agent-fun/bars-replay/v1.
//
// Strategy (deterministic, no network, no clock, no randomness):
//   1. Probe: on the first tradable batch, buy a small equal slice (1.2% of equity) of every
//      symbol. This keeps some upside participation from bar one and guarantees the minimum
//      trade count even if the whole window trends down.
//   2. Rotate every 12 hourly bars (first rotation after 12 bars of history): rank symbols by
//      12-bar momentum minus a volatility penalty (0.5 * hourly stdev * sqrt(12)), hold the
//      top 3 with a positive score at a 24%-of-equity target each (under the 25% weight cap),
//      sell everything else and sit in cash when nothing scores positive. Cash is a position:
//      in a falling window it beats buy-and-hold by not holding.
//   3. Risk exits checked every bar between rotations: sell a position down 3% from its
//      average cost, or down 2.5% from its peak close once it has been up more than 1%.
// Orders decided on a bar fill at the next bar's open; a sell's proceeds never fund a buy in
// the same reply, so rotation buys are sized from cash on hand (the probe/cash reserve makes
// this work) and any shortfall is topped up at the next rotation.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_BPS = 120n; // 1.2% of equity per symbol at the start
const TARGET_BPS = 2400n; // 24% of equity per held symbol (cap is 2500 bps)
const LOOKBACK = 12; // hourly bars of momentum history
const ROTATE_EVERY = 12; // hourly bars between rotations
const HOLD_TOP = 3;
const VOL_PENALTY = 0.5;
const STOP_LOSS = 0.03;
const TRAIL_STOP = 0.025;
const TRAIL_ARM = 0.01;
const MAX_SLIPPAGE_BPS = 10_000;

/** Close history per symbol, oldest first, one entry per batch seen (null before its first bar). */
const closes = new Map<string, (number | null)[]>();
/** Peak close since the position was first seen, per held symbol. */
const peaks = new Map<string, number>();
let probed = false;

function record(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const c = state.close(symbol);
    hist.push(c === null ? null : Number(c));
    closes.set(symbol, hist);
    if (c !== null && state.positions.has(symbol)) {
      const now = Number(c);
      peaks.set(symbol, Math.max(peaks.get(symbol) ?? now, now));
    }
  }
  for (const symbol of [...peaks.keys()]) {
    if (!state.positions.has(symbol)) peaks.delete(symbol);
  }
}

/** 12-bar momentum minus a volatility penalty, or null without enough history. */
function score(symbol: string): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= LOOKBACK) return null;
  const now = hist[hist.length - 1];
  const then = hist[hist.length - 1 - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined || then <= 0) return null;
  const rets: number[] = [];
  for (let i = hist.length - LOOKBACK; i < hist.length; i++) {
    const a = hist[i - 1];
    const b = hist[i];
    if (a === null || a === undefined || b === null || b === undefined || a <= 0) return null;
    rets.push(b / a - 1);
  }
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) * (x - mean), 0) / rets.length;
  const vol = Math.sqrt(variance);
  return now / then - 1 - VOL_PENALTY * vol * Math.sqrt(LOOKBACK);
}

/** Symbols whose position breached the stop-loss or the armed trailing stop this bar. */
function riskExits(state: BarsState): Set<string> {
  const exits = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    const value = state.value(symbol, pos.qty);
    if (pos.cost <= 0n || value <= 0n) continue;
    const ratio = Number(value) / Number(pos.cost); // 1 = break-even vs average cost (fees in)
    const peak = peaks.get(symbol);
    const close = state.close(symbol);
    // Peak close relative to break-even: peakValue/cost = ratio * peak/close.
    const peakRatio = peak !== undefined && close !== null && Number(close) > 0 ? ratio * (peak / Number(close)) : ratio;
    if (ratio <= 1 - STOP_LOSS) exits.add(symbol);
    else if (peakRatio >= 1 + TRAIL_ARM && ratio <= peakRatio * (1 - TRAIL_STOP)) exits.add(symbol);
  }
  return exits;
}

function sellAll(state: BarsState, symbols: Iterable<string>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of symbols) {
    const pos = state.positions.get(symbol);
    if (pos !== undefined && pos.qty > 0n) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    record(state);
    if (state.warmingUp) return [];
    const elapsed = batch.seq - state.warmupBars;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    if (!probed) {
      probed = true;
      const slice = (state.equity * PROBE_BPS) / 10_000n;
      if (slice < minNotional) return [];
      return state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null)
        .map((symbol): OrderInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    }

    const exits = riskExits(state);
    const isRotation = elapsed >= LOOKBACK && elapsed % ROTATE_EVERY === 0;
    if (!isRotation) return sellAll(state, exits);

    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, score: score(symbol) }))
      .filter((x): x is { symbol: string; score: number } => x.score !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const want = ranked.filter((x) => x.score > 0).slice(0, HOLD_TOP).map((x) => x.symbol);
    for (const symbol of state.positions.keys()) {
      if (!want.includes(symbol)) exits.add(symbol);
    }

    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const target = (state.equity * TARGET_BPS) / 10_000n;
    for (const symbol of want) {
      if (exits.has(symbol) || state.close(symbol) === null) continue;
      const pos = state.positions.get(symbol);
      const current = pos === undefined ? 0n : state.value(symbol, pos.qty);
      if (current >= (target * 85n) / 100n) continue; // close enough; avoid churn
      let amount = target - current;
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= amount;
    }
    orders.push(...sellAll(state, exits));
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
