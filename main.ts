// DipScalp — a BTC scalp bot for make.fun's btc-race-4h-20261129-1500.
//
// Idea: on 1-minute cbBTC bars the only repeatable edges this bot bets on are
// (1) sharp 15-minute dips partially revert over the next hour, and (2) sharp
// 10-minute bursts keep running for about an hour. Everything else is noise
// once a ~26 bps full-size round trip is paid, so the bot trades rarely and
// in tranches, and manufactures its trade count with tiny $100 dip-scalps
// that stop once 24 fills are banked (the race needs 20 trades; the cap
// keeps the churn from eating the core's profit). A late-window fallback
// forces the small scalps after bar 180 if the fill count is still short.
//
// Every decision comes from closed bars and the fills the harness reports.
// No clock, no environment, no randomness: two runs on the same bars send
// the same orders, byte for byte.
//
// Money rules (all amounts in micro-USDC, 1 USDC = 1_000_000 units):
//   - one open position only; buys are tranched so each fill pays less
//     constant-product impact (impact grows with the square of size)
//   - a buy is at least $100, a sell at least $100 unless it empties the
//     position; max_slippage_bps 300 keeps fills from chasing a gap

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // micro-USDC per USDC
const MIN_NOTIONAL = 100n * USDC;

// --- strategy knobs (round numbers, few of them, chosen on the dev window
// and checked on rolling 4-hour slices so they are not fitted to one rally)
const DIP_BARS = 15; // dip window, bars
const DIP_BPS = 50; // 15-bar fall that fires a core buy
const BURST_BARS = 10; // burst window, bars
const BURST_BPS = 25; // 10-bar rise that fires a core buy
const CORE_TRANCHES = 8; // buys / sells are split this many ways
const CORE_HOLD_BARS = 60; // core position's fixed hold
const TRAIL_BPS = 50; // trailing stop below the peak close, core only
const CHURN_NOTIONAL = 100n * USDC; // tiny scalp size (the $100 minimum)
const CHURN_BARS = 5; // churn dip window, bars
const CHURN_BPS = 5; // 5-bar fall that fires a churn scalp
const CHURN_HOLD_BARS = 5; // churn scalp's fixed hold
const CHURN_CAP = 24; // stop churning once this many fills are banked
const FALLBACK_BAR = 180; // after this bar, force churn if fills < 20
const FALLBACK_TRADES = 20; // the race's minimum-trade guardrail
const MAX_SLIPPAGE_BPS = 300;

type Phase = 'flat' | 'buying' | 'long' | 'selling';
type Mode = 'core' | 'churn';

interface Pending {
  side: 'buy' | 'sell';
  id: string;
}

const closes: number[] = [];
let phase: Phase = 'flat';
let mode: Mode = 'core';
let tranchesTotal = 0;
let tranchesDone = 0;
let heldBars = 0;
let peakPrice = 0; // highest close seen while long
let filledTrades = 0; // filled orders this run (the guardrail count)
let pending: Pending | null = null;
let orderSeq = 0;

function retBps(barsBack: number): number {
  const n = closes.length;
  if (n <= barsBack) return 0;
  return (closes[n - 1] / closes[n - 1 - barsBack] - 1) * 10_000;
}

function nextId(): string {
  orderSeq += 1;
  return `o${orderSeq}`;
}

function buyNotional(state: BarsState): bigint {
  // One tranche of the cash on hand, never below the $100 minimum.
  const remaining = Math.max(1, tranchesTotal - tranchesDone);
  const notional = state.cash / BigInt(remaining);
  if (notional < MIN_NOTIONAL) return state.cash >= MIN_NOTIONAL ? state.cash : 0n;
  return notional;
}

function sellQty(state: BarsState): bigint {
  const pos = state.positions.get(SYMBOL);
  if (!pos || pos.qty <= 0n) return 0n;
  const remaining = Math.max(1, tranchesTotal - tranchesDone);
  if (remaining <= 1) return pos.qty;
  const q = pos.qty / BigInt(remaining);
  // A sell must be worth at least $100 at the latest close unless it
  // empties the position; a too-small tranche sells everything instead.
  const close = state.close(SYMBOL);
  if (close !== null && state.value(SYMBOL, q, close) < MIN_NOTIONAL) return pos.qty;
  return q;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // Fold in the fills of the order decided on the previous batch.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (pending !== null && fill.client_id === pending.id) pending = null;
      continue;
    }
    if (fill.client_id.startsWith('_')) continue; // the harness's own closes
    filledTrades += 1;
    if (pending !== null && fill.client_id === pending.id) {
      tranchesDone += 1; // only a fill advances the tranche counter
      pending = null;
    }
  }

  for (const bar of batch.bars) {
    if (bar.symbol === SYMBOL) closes.push(Number(bar.c));
  }
  if (state.warmingUp) return [];
  if (closes.length < DIP_BARS + 2) return [];
  if (pending !== null) return []; // one order in flight at a time

  // Advance the phase now that the previous batch's fills are known: a
  // rejected order leaves its tranche counter alone, so it is retried.
  if (phase === 'buying' && tranchesDone >= tranchesTotal) {
    phase = 'long';
    heldBars = 0;
    peakPrice = closes[closes.length - 1];
  }
  if (phase === 'selling' && tranchesDone >= tranchesTotal) {
    phase = 'flat';
    peakPrice = 0;
  }

  const close = closes[closes.length - 1];

  if (phase === 'flat') {
    const dip = retBps(DIP_BARS) <= -DIP_BPS;
    const burst = retBps(BURST_BARS) >= BURST_BPS;
    if (dip || burst) {
      phase = 'buying';
      mode = 'core';
      tranchesTotal = state.cash >= 8n * MIN_NOTIONAL ? CORE_TRANCHES : Math.max(1, Number(state.cash / (125n * USDC)));
      tranchesDone = 0;
      heldBars = 0;
      peakPrice = 0;
    } else if (
      state.cash >= CHURN_NOTIONAL &&
      filledTrades < CHURN_CAP &&
      (retBps(CHURN_BARS) <= -CHURN_BPS ||
        (state.seq >= FALLBACK_BAR && filledTrades < FALLBACK_TRADES))
    ) {
      phase = 'buying';
      mode = 'churn';
      tranchesTotal = 1;
      tranchesDone = 0;
      heldBars = 0;
      peakPrice = 0;
    } else {
      return [];
    }
  }

  if (phase === 'buying') {
    const notional = mode === 'core' ? buyNotional(state) : CHURN_NOTIONAL;
    if (notional < MIN_NOTIONAL || notional > state.cash) {
      phase = 'flat'; // cannot place this buy; do not stall the machine
      return [];
    }
    const id = nextId();
    pending = { side: 'buy', id };
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
  }

  if (phase === 'long') {
    heldBars += 1;
    if (close > peakPrice) peakPrice = close;
    const trailHit = mode === 'core' && peakPrice > 0 && (close / peakPrice - 1) * 10_000 <= -TRAIL_BPS;
    const timeUp = mode === 'core' ? heldBars >= CORE_HOLD_BARS : heldBars >= CHURN_HOLD_BARS;
    if (trailHit || timeUp) {
      phase = 'selling';
      tranchesTotal = mode === 'core' ? CORE_TRANCHES : 1;
      tranchesDone = 0;
    } else {
      return [];
    }
  }

  if (phase === 'selling') {
    const qty = sellQty(state);
    if (qty <= 0n) {
      phase = 'flat';
      return [];
    }
    const id = nextId();
    pending = { side: 'sell', id };
    return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
  }

  return [];
}

await runBars({
  onBatch(state, batch) {
    return onBatch(state, batch);
  },
});
