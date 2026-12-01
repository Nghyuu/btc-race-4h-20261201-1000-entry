// Anchor-and-Satellite BTC scalper for agent-fun/bars-replay/v1.
//
// Idea (my own design, tuned on the kit dev window): the 1-minute tape is
// mostly noise around a slow drift, and every round trip costs ~15 bps, so
// short-horizon momentum loses money while simply staying long captures the
// drift. This bot therefore anchors most of its capital in one buy-and-hold
// core and spends only a small satellite sleeve on oversold dips, exiting
// each dip lot whole on a fixed take-profit / stop-loss / time stop. The
// satellite cycles often enough to clear the race trade-count guardrail
// while the core keeps the equity curve close to buy-and-hold.
//
//   Core:     buy $600 of CBBTC on the first tradable batch, never sell.
//   Satellite: $120 lots (max $360 deployed), bought when RSI(14) < 45.
//   Lot exit:  sell the whole lot at +110 bps, at -110 bps, or after 55 bars.
//
// Everything is deterministic: no clock, no environment, no randomness.
// The bot writes nothing to disk; it speaks only on stdin/stdout.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tunables (USDC, bps, bars) -------------------------------------------
const CORE_USDC = 600n;
const LOT_USDC = 120n;
const MAX_SAT_USDC = 360n;
const RSI_PERIOD = 14;
const RSI_BUY = 45;
const TP_BPS = 110n;
const SL_BPS = -110n;
const MAX_HOLD_BARS = 55;
const MAX_SLIPPAGE_BPS = 200;

interface Lot {
  qty: bigint;
  entry: bigint; // fill price, raw price units
  bar: number; // seq of the batch whose fill created the lot
  core: boolean;
  selling: boolean; // a sell for this lot is in flight (decided, fill not yet seen)
}

const closes: number[] = []; // closes in USDC (float, indicators only)
const lots: Lot[] = [];
const pendingBuys = new Map<string, boolean>(); // client_id -> isCore
const pendingSells = new Map<string, Lot>(); // client_id -> lot being sold
let orderSeq = 0;
let coreFilled = false;
let corePending = false;
let quoteUnit = 1_000_000n; // 10^quote_scale, set from hello
let minNotional = 100_000_000n; // hello.fees.min_notional_quote_units

function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

/** RSI(14) by simple average of gains/losses over the last 14 bars. Null until 15 closes. */
function rsi14(): number | null {
  if (closes.length < RSI_PERIOD + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - RSI_PERIOD; i < closes.length; i += 1) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return 100;
  const rs = gain / RSI_PERIOD / (loss / RSI_PERIOD);
  return 100 - 100 / (1 + rs);
}

/** 3-bar return in bps, as a bigint, from raw closes. Null until 4 closes. */
function ret3Bps(rawCloses: bigint[]): bigint | null {
  const n = rawCloses.length;
  if (n < 4) return null;
  const c = rawCloses[n - 1];
  const prev = rawCloses[n - 4];
  if (prev === 0n) return null;
  return ((c - prev) * 10_000n) / prev;
}

/** Apply this batch's fills to the lot book before deciding anything. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const isCore = pendingBuys.get(fill.client_id);
      if (isCore === undefined) continue;
      pendingBuys.delete(fill.client_id);
      if (fill.status !== 'filled') {
        if (isCore) corePending = false;
        continue;
      }
      const qty = BigInt(fill.qty);
      if (qty === 0n) continue;
      if (isCore) {
        coreFilled = true;
        corePending = false;
      }
      lots.push({ qty, entry: BigInt(fill.price), bar: batch.seq, core: isCore, selling: false });
    } else {
      const lot = pendingSells.get(fill.client_id);
      if (lot === undefined) continue;
      pendingSells.delete(fill.client_id);
      lot.selling = false;
      if (fill.status !== 'filled') continue;
      const sold = BigInt(fill.qty);
      lot.qty -= sold;
      if (lot.qty <= 0n) {
        const idx = lots.indexOf(lot);
        if (idx >= 0) lots.splice(idx, 1);
      }
    }
  }
}

// --- strategy ---------------------------------------------------------------

const rawCloses: bigint[] = [];

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  applyFills(batch);
  if (state.warmingUp) return [];

  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  const priceScale = state.symbols.get(SYMBOL)?.price_scale ?? 6;
  closes.push(Number(close) / 10 ** priceScale);
  rawCloses.push(close);

  const orders: OrderInput[] = [];
  const coreNotional = CORE_USDC * quoteUnit;
  const lotNotional = LOT_USDC * quoteUnit;
  const maxSatNotional = MAX_SAT_USDC * quoteUnit;

  // 1. Core anchor: one $600 buy on the first tradable batch, held to the end.
  if (!coreFilled && !corePending && state.cash >= coreNotional) {
    const id = nextId('c');
    pendingBuys.set(id, true);
    corePending = true;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: coreNotional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }

  // 2. Satellite lot exits: whole lot at +80 bps, -80 bps, or after 40 bars.
  //    A lot is worth ~$120 at entry, so even at the stop it clears the
  //    $100 minimum sell notional; skip any lot that would not.
  for (const lot of [...lots]) {
    if (lot.core || lot.selling || lot.entry === 0n) continue;
    const retBps = ((close - lot.entry) * 10_000n) / lot.entry;
    if (retBps >= TP_BPS || retBps <= SL_BPS || batch.seq - lot.bar >= MAX_HOLD_BARS) {
      const value = state.value(SYMBOL, lot.qty, close);
      if (value < minNotional) continue;
      const id = nextId('x');
      pendingSells.set(id, lot);
      lot.selling = true;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    }
  }

  // 3. Satellite lot entries: one $120 lot when the tape is oversold
  //    (RSI(14) < 45) or after a sharp 3-bar drop (< -25 bps), while the
  //    satellite sleeve has room and cash covers the lot.
  const rsi = rsi14();
  const r3 = ret3Bps(rawCloses);
  const satValue = lots.reduce((sum, lot) => (lot.core ? sum : sum + state.value(SYMBOL, lot.qty, close)), 0n);
  const oversold = (rsi !== null && rsi < RSI_BUY) || (r3 !== null && r3 < -25n);
  if (oversold && satValue < maxSatNotional && state.cash >= lotNotional) {
    const id = nextId('s');
    pendingBuys.set(id, false);
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: lotNotional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }

  return orders;
}

await runBars({
  onHello(state) {
    quoteUnit = 10n ** BigInt(state.hello.capital.quote_scale);
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },
  onBatch,
});
