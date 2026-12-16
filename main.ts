// Polar Night SOL Hourly Sprint — paper-trading bot for agent-fun/bars-replay/v1.
//
// Strategy (guardrail-first, few parameters, no per-window tuning):
//   1. Probe: on the first tradable bar buy an equal 20%-of-equity probe across
//      the whole universe, so the bot participates without committing capital
//      before it has seen any hourly bars.
//   2. Survivor rebalance every 12 bars, driven by the basket's 12-bar return:
//        basket up   (> +0.5%): 100% exposure in the top-5 relative-strength
//                                symbols (each capped by the 25% weight cap);
//        basket flat (-0.5..+0.5%): 70% exposure in the top-5;
//        basket down (< -0.5%): 15% core in the top-3 survivors plus a dip
//                                sleeve (below), total exposure capped at 65%.
//   3. Dip-buy: any bar after the first 12, a symbol down at least 3% over
//      12 bars whose latest close stopped falling is bought up to 18% weight.
//      In a down basket the same idea uses a 6-bar, -2.5% dip at 15% weight.
//   4. Capital preservation: any position worth 5% less than its cost is sold
//      in full on that bar (the order fills at the next bar's open).
// Orders are target-weight adjustments larger than 0.3% of equity, sells
// first, each capped at 100 bps slippage from the deciding close. The bot is
// deterministic: no clock, no environment, no randomness — the same bars
// always produce the same orders. It speaks the line protocol directly:
// hello / batch / done in on stdin, one reply line per batch on stdout.

import { createInterface } from 'node:readline';

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface Position {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface Account {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
}

type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// --- strategy parameters (the whole set; nothing is tuned per window) ---
const PROBE_WEIGHT = 0.2; // initial equal-weight probe, fraction of equity
const REBALANCE_BARS = 12; // survivor rebalance cadence and trend lookback
const TREND_BAND = 0.005; // basket 12-bar return that counts as up / down
const UP_EXPOSURE = 1.0; // target exposure in an up basket
const FLAT_EXPOSURE = 0.7; // target exposure in a flat basket
const DOWN_CORE = 0.15; // survivor core kept in a down basket
const DOWN_MAX_EXPOSURE = 0.65; // hard cap on exposure in a down basket
const DIP_WEIGHT = 0.18; // dip-buy target weight (any-bar entries)
const DIP_DROP = -0.03; // 12-bar drop that qualifies as a dip
const DIP_SLEEVE_WEIGHT = 0.15; // dip target weight inside a down basket
const DIP_SLEEVE_DROP = -0.025; // 6-bar drop that qualifies in a down basket
const STOP_LOSS = 0.95; // sell when value <= 95% of cost
const MIN_ADJUST = 0.003; // ignore target adjustments under 0.3% of equity
const MAX_SLIPPAGE_BPS = 100; // 1% from the deciding close

// --- bot state ---
let symbols: HelloSymbol[] = [];
let quoteScale = 6;
let maxWeightBps = 2500;
let maxOrdersPerBar = 16;
let minNotional = 1_000_000n;
let warmupBars = 0;
let cash = 0n;
let equity = 0n;
let orderSeq = 0;
const closes = new Map<string, number[]>();
const latestClose = new Map<string, bigint>();
const held = new Map<string, { qty: bigint; cost: bigint }>();

function valueOf(symbol: string, qty: bigint): bigint {
  const meta = symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (meta === undefined || price === undefined || qty === 0n) return 0n;
  const num = qty * price * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

function retOver(symbol: string, bars: number): number | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= bars) return null;
  const then = hist[hist.length - 1 - bars];
  const now = hist[hist.length - 1];
  if (then === undefined || now === undefined || then <= 0) return null;
  return now / then - 1;
}

function stabilizing(symbol: string): boolean {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length < 2) return false;
  return hist[hist.length - 1] >= hist[hist.length - 2];
}

/** Target weights (fraction of equity) decided on tradable bar `i`. */
function targetWeights(i: number): Map<string, number> {
  const names = symbols.map((s) => s.symbol);
  const target = new Map<string, number>(names.map((n) => [n, 0]));
  const current = new Map<string, number>();
  for (const n of names) {
    const pos = held.get(n);
    const v = pos === undefined ? 0n : valueOf(n, pos.qty);
    current.set(n, equity > 0n ? Number(v) / Number(equity) : 0);
  }

  if (i === 0) {
    // Probe: equal slices of a fifth of equity across the universe.
    for (const n of names) target.set(n, PROBE_WEIGHT / names.length);
    return target;
  }

  // Start from current weights; stops and dip entries adjust from there,
  // while a rebalance bar recomputes the whole book.
  for (const n of names) target.set(n, current.get(n) ?? 0);
  for (const n of names) {
    const pos = held.get(n);
    if (pos !== undefined && pos.cost > 0n) {
      const v = valueOf(n, pos.qty);
      if (Number(v) <= STOP_LOSS * Number(pos.cost)) target.set(n, 0);
    }
  }

  if (i % REBALANCE_BARS !== 0) {
    // Dip-buy entries between rebalances, only with a full lookback and
    // only while total exposure stays under the down-basket cap: a dip is
    // a reason to add risk selectively, never to lever into a falling book.
    const exposure = [...target.values()].reduce((a, x) => a + x, 0);
    if (i >= REBALANCE_BARS && exposure < DOWN_MAX_EXPOSURE) {
      for (const n of names) {
        const r = retOver(n, REBALANCE_BARS);
        if ((target.get(n) ?? 0) < 0.05 && r !== null && r <= DIP_DROP && stabilizing(n)) {
          target.set(n, DIP_WEIGHT);
        }
      }
    }
    return target;
  }

  // Survivor rebalance on the basket's trend over the lookback.
  const look = Math.min(REBALANCE_BARS, i);
  const rets = new Map<string, number>();
  for (const n of names) rets.set(n, retOver(n, look) ?? 0);
  const basket = names.reduce((a, n) => a + (rets.get(n) ?? 0), 0) / names.length;
  const ranked = [...names].sort((a, b) => (rets.get(b) ?? 0) - (rets.get(a) ?? 0));
  for (const n of names) target.set(n, 0);

  if (basket > TREND_BAND) {
    let sel = ranked.slice(0, 5).filter((n) => (rets.get(n) ?? 0) > -0.01);
    if (sel.length === 0) sel = ranked.slice(0, 3);
    const w = Math.min(maxWeightBps / 10_000, UP_EXPOSURE / sel.length);
    for (const n of sel) target.set(n, w);
  } else if (basket > -TREND_BAND) {
    const sel = ranked.slice(0, 5);
    const w = Math.min(maxWeightBps / 10_000, FLAT_EXPOSURE / sel.length);
    for (const n of sel) target.set(n, w);
  } else {
    for (const n of ranked.slice(0, 3)) target.set(n, DOWN_CORE / 3);
    for (const n of names) {
      const r6 = retOver(n, Math.min(6, i));
      if (r6 !== null && r6 <= DIP_SLEEVE_DROP && stabilizing(n)) {
        target.set(n, Math.max(target.get(n) ?? 0, DIP_SLEEVE_WEIGHT));
      }
    }
    const total = [...target.values()].reduce((a, x) => a + x, 0);
    if (total > DOWN_MAX_EXPOSURE) {
      for (const n of names) target.set(n, ((target.get(n) ?? 0) * DOWN_MAX_EXPOSURE) / total);
    }
  }
  return target;
}

/** Turn target weights into orders: sells first, then buys within cash. */
function ordersFor(target: Map<string, number>): Order[] {
  const orders: Order[] = [];
  if (equity <= 0n) return orders;
  const minAdjust = BigInt(Math.floor(MIN_ADJUST * Number(equity)));
  const weightCap = (BigInt(maxWeightBps) * equity) / 10_000n;
  let cashLeft = cash;

  for (const { symbol } of symbols) {
    const pos = held.get(symbol);
    if (pos === undefined || pos.qty === 0n) continue;
    const curVal = valueOf(symbol, pos.qty);
    const tgtVal = BigInt(Math.floor((target.get(symbol) ?? 0) * Number(equity)));
    if (curVal - tgtVal <= minAdjust) continue;
    // Sell the fraction of the position that brings it to target.
    const qty = tgtVal <= 0n ? pos.qty : (pos.qty * (curVal - tgtVal)) / curVal;
    if (qty === 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `o${++orderSeq}`,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  for (const { symbol } of symbols) {
    if (orders.length >= maxOrdersPerBar) break;
    if (!latestClose.has(symbol)) continue; // never buy a symbol with no bar yet
    const pos = held.get(symbol);
    const curVal = pos === undefined ? 0n : valueOf(symbol, pos.qty);
    const tgtVal = BigInt(Math.floor((target.get(symbol) ?? 0) * Number(equity)));
    let spend = tgtVal - curVal;
    if (spend <= minAdjust) continue;
    const room = weightCap - curVal;
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    if (spend < minNotional) continue;
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol,
      notional_quote_units: spend.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashLeft -= spend;
  }
  return orders.slice(0, maxOrdersPerBar);
}

function applyAccount(account: Account): void {
  cash = BigInt(account.cash_quote_units);
  equity = BigInt(account.equity_quote_units);
  held.clear();
  for (const p of account.positions) {
    held.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
  }
}

// --- agent-fun/bars-replay/v1 line loop ---
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Record<string, unknown>;
  if (msg.type === 'hello') {
    symbols = msg.symbols as HelloSymbol[];
    quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
    const caps = msg.caps as { max_weight_bps: number; max_orders_per_bar: number };
    maxWeightBps = caps.max_weight_bps;
    maxOrdersPerBar = caps.max_orders_per_bar;
    minNotional = BigInt((msg.fees as { min_notional_quote_units: string }).min_notional_quote_units);
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
    cash = equity = BigInt((msg.capital as { quote_units: string }).quote_units);
  } else if (msg.type === 'batch') {
    const seq = msg.seq as number;
    for (const bar of msg.bars as Bar[]) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(bar.c));
      closes.set(bar.symbol, hist);
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    applyAccount(msg.account as Account);
    const i = seq - warmupBars;
    const orders = i < 0 ? [] : ordersFor(targetWeights(i));
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
