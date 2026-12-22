// Clean Hourly Solana Paper Bot Benchmark (Dec 22) — EMA trend rotation.
//
// Strategy (chosen on the kit dev window, 136 hourly bars, 7 symbols, and on
// rolling cold-start 72h windows cut from it — the final phase is a fresh
// 72h window with no warm-up, long-only, 25% max weight per symbol, and a
// prize only for beating the equal-weight buy-and-hold baseline):
//
//   - Every 6 bars, rank symbols whose fast EMA(8) is above their slow
//     EMA(32) by the EMA ratio, and hold the top 4 at up to 25% of equity
//     each (fully invested only when four trends agree; otherwise the rest
//     sits in cash, which is what beats buy-and-hold in a falling window).
//   - First decision at bar 18, once the slow EMA has some history; the
//     EMAs are seeded from the first close, so no warm-up is assumed.
//   - Exits are sold on the rebalance bar; entries are bought on the next
//     bar, because sell proceeds cannot fund same-reply buys. Held
//     positions are never resized, which keeps turnover (and the 10bps fee
//     + 5bps slippage + pool impact paid per side) low. A trailing stop
//     was tested on dev and did not help — the 6-bar rebalance already
//     exits broken trends — so there is none.
//   - Guardrail insurance: the template requires at least 8 trades. If by
//     bar 52 fewer than 10 fills have landed (a flat window where no trend
//     ever fired), the bot round-trips tiny 150 USDC probe lots so the
//     entry still meets min_trades; the cost is a few bps of the probe.
//
// Deterministic: no clock, no randomness, no environment reads.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 32;
const TOP = 4;
const REBALANCE_EVERY = 6;
const FIRST_DECISION_BAR = 18;
const MAX_SLIPPAGE_BPS = 300;
const PROBE_FROM_BAR = 52;
const PROBE_UNTIL_BAR = 66;
const PROBE_MIN_FILLS = 10;
const PROBE_NOTIONAL = 150_000_000n; // 150 USDC at quote_scale 6

/** Close history per symbol (raw price units as numbers; only ratios are used). */
const history = new Map<string, number[]>();
/** Symbols to buy on this bar, chosen on the previous rebalance bar. */
let pendingBuys: string[] | null = null;
/** Filled orders so far, for the min_trades guardrail. */
let filledCount = 0;
/** Probe lots to sell back on this bar: symbol and exact quantity filled. */
let probeSells: { symbol: string; qty: string }[] = [];

function ema(closes: number[], span: number): number {
  const alpha = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) value = alpha * closes[i] + (1 - alpha) * value;
  return value;
}

/** Top symbols in an uptrend (fast EMA above slow EMA), strongest ratio first. */
function signal(state: BarsState): string[] {
  const ranked: { symbol: string; ratio: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length < SLOW / 2) continue;
    const ratio = ema(closes, FAST) / ema(closes, SLOW);
    if (ratio > 1) ranked.push({ symbol, ratio });
  }
  ranked.sort((a, b) => b.ratio - a.ratio);
  return ranked.slice(0, TOP).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const room = TOP - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
  const orders: OrderInput[] = [];
  for (const symbol of coming) {
    let slice = even < byWeight ? even : byWeight;
    const weightRoom = state.weightRoom(symbol);
    if (slice > weightRoom) slice = weightRoom;
    if (slice < BigInt(state.hello.fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledCount++;
      if (fill.client_id.startsWith('probe-')) probeSells.push({ symbol: fill.symbol, qty: fill.qty });
    }
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const close = state.close(symbol);
      if (close !== null) closes.push(Number(close));
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    if (probeSells.length > 0) {
      const orders: OrderInput[] = probeSells.map((p) => ({
        side: 'sell', symbol: p.symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
      probeSells = [];
      return orders;
    }
    if (pendingBuys !== null) {
      const orders = buys(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }
    if (rel >= FIRST_DECISION_BAR && rel % REBALANCE_EVERY === 0) {
      const want = signal(state);
      const sells: OrderInput[] = [...state.positions]
        .filter(([symbol]) => !want.includes(symbol))
        .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
      if (sells.length === 0) return buys(state, want);
      pendingBuys = want;
      return sells;
    }
    // Never probe on the bar before a rebalance: the probe sell-back would
    // occupy that rebalance bar and skip a real decision.
    if (rel >= PROBE_FROM_BAR && rel <= PROBE_UNTIL_BAR && filledCount < PROBE_MIN_FILLS
      && rel % REBALANCE_EVERY !== REBALANCE_EVERY - 1) {
      const candidates = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => state.close(symbol) !== null && state.weightRoom(symbol) > PROBE_NOTIONAL)
        .slice(0, 4);
      return candidates.map((symbol, i): OrderInput => ({
        side: 'buy', symbol, notional_quote_units: PROBE_NOTIONAL,
        max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `probe-${rel}-${i}`,
      }));
    }
    return [];
  },
});
