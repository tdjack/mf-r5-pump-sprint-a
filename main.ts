// Crossing-momentum paper bot for the pump.fun replay harness.
// Coordinator revision: guardrail pace module stays — a bot that never
// trades cannot win, and one that blows the drawdown cap cannot either.
//
// Most new pump.fun coins die within minutes; the ones that keep running
// announce themselves by pushing real SOL reserves through round levels with
// broad participation. This bot buys only on the first upward crossing of the
// 10 SOL and 25 SOL real-reserve levels, and only when the move is young,
// already up 1.5x-3x from its first trade, and driven by at least 15 distinct
// recent buyers rather than one whale. Entries are sized as a fraction of the
// harness size cap (with headroom, because the cap is re-checked when the
// order fills two slots later) and exited by stop loss, take profit, a
// trailing stop, and time stops so no position slot is parked in a dead coin.
//
// A small "pace" module keeps the entry rate high enough to clear the
// competition's minimum round-trip guardrail inside a 6-hour window: if
// entries fall behind schedule it takes small, quick in-and-out trades on
// liquid young coins. Deterministic throughout: no clock, no randomness, no
// network. Paper trading only -- orders go to the replay harness.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Primary crossing-momentum parameters.
const CROSS_LEVELS_SOL = [10, 25];
const MAX_OVERSHOOT = 1.8; // reserves may not jump far past the level
const MAX_AGE_SLOTS = 1800;
const MIN_PRICE_UP = 1.5;
const MAX_PRICE_UP = 3.0;
const FLOW_WINDOW_SLOTS = 200;
const MIN_NET_FLOW_SOL = 0.8;
const MIN_BUY_SHARE = 0.6;
const MIN_BUYERS = 15;
const MIN_TRADES = 10;
const STAKE_LAMPORTS = 400_000_000n; // 0.4 SOL max per primary entry
const MIN_STAKE_LAMPORTS = 50_000_000n;

// Pace (guardrail) module parameters.
const PACE_TARGET_ENTRIES = 24; // entries wanted by the end of a 6h window
const PACE_WINDOW_SLOTS = 54_000; // ~6 hours of slots
const FILLER_MIN_REAL_SOL = 2.5;
const FILLER_MAX_REAL_SOL = 12;
const FILLER_MAX_AGE_SLOTS = 2400;
const FILLER_MIN_BUYERS = 5;
const FILLER_STAKE_LAMPORTS = 40_000_000n; // 0.04 SOL
const FILLER_MIN_STAKE_LAMPORTS = 15_000_000n; // above the 0.01 SOL round-trip bar

const MAX_ENTRIES = 400;
const BUY_SLIPPAGE_BPS = 2500;
const SELL_SLIPPAGE_BPS = 4000;

interface FlowTick {
  slot: number;
  signedSol: number; // +buy / -sell, in lamports
  buyer: string | null;
}

interface Coin {
  createdSlot: number | null;
  firstPrice: number | null;
  trades: number;
  prevReal: bigint;
  crossed: Set<number>;
  flow: FlowTick[];
}

interface Held {
  kind: 'primary' | 'filler';
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const orderMint = new Map<string, string>(); // client_id -> mint, for fill tracking
let entriesDone = 0;
let orderSeq = 0;
let firstSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function flowStats(coin: Coin, slot: number): { buy: number; sell: number; buyers: number } {
  let buy = 0;
  let sell = 0;
  const buyers = new Set<string>();
  for (const tick of coin.flow) {
    if (tick.slot < slot - FLOW_WINDOW_SLOTS) continue;
    if (tick.signedSol >= 0) {
      buy += tick.signedSol;
      if (tick.buyer) buyers.add(tick.buyer);
    } else {
      sell -= tick.signedSol;
    }
  }
  return { buy, sell, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const orders: OrderInput[] = [];
    const budget = state.hello.caps.max_orders_per_batch;

    // Reconcile fills: a rejected buy frees its record, a rejected sell
    // re-arms the exit, a filled buy sets the true entry price.
    for (const fill of batch.fills) {
      const mint = orderMint.get(fill.client_id);
      if (!mint) continue;
      orderMint.delete(fill.client_id);
      const info = held.get(mint);
      if (!info) continue;
      if (fill.status !== 'filled') {
        if (fill.side === 'buy') held.delete(mint);
        else info.selling = false;
      } else if (fill.side === 'buy' && Number(fill.token_amount) > 0) {
        info.entryPrice = Number(fill.quote_lamports) / Number(fill.token_amount);
        info.peakPrice = Math.max(info.peakPrice, info.entryPrice);
      }
    }

    // Observe this batch's trades.
    const touched: string[] = [];
    const seenTouched = new Set<string>();
    for (const e of batch.events) {
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          createdSlot: e.event === 'CreateEvent' ? slot : null,
          firstPrice: null,
          trades: 0,
          prevReal: 0n,
          crossed: new Set(),
          flow: [],
        };
        coins.set(e.mint, coin);
      }
      if (e.event !== 'TradeEvent') continue;
      const curve = state.curves.get(e.mint);
      if (curve) {
        const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (p > 0 && coin.firstPrice === null) coin.firstPrice = p;
      }
      coin.trades += 1;
      const amount = Number(e.sol_amount);
      coin.flow.push({ slot, signedSol: e.is_buy ? amount : -amount, buyer: e.is_buy ? e.user : null });
      while (coin.flow.length > 0 && coin.flow[0].slot < slot - FLOW_WINDOW_SLOTS) coin.flow.shift();
      if (!seenTouched.has(e.mint)) {
        seenTouched.add(e.mint);
        touched.push(e.mint);
      }
    }

    // Exits first, so a freed slot is visible to later batches.
    for (const [mint, info] of held) {
      const pos = state.positions.get(mint);
      if (!pos) {
        if (slot - info.entrySlot > 3000) held.delete(mint);
        continue;
      }
      if (info.selling || orders.length >= budget) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || info.entryPrice <= 0) continue;
      if (price > info.peakPrice) info.peakPrice = price;
      const gain = price / info.entryPrice;
      const age = slot - info.entrySlot;
      let exit = false;
      if (info.kind === 'primary') {
        exit =
          gain <= 0.82 ||
          gain >= 1.6 ||
          (info.peakPrice >= info.entryPrice * 1.3 && price <= info.peakPrice * 0.82) ||
          age >= 5400 ||
          (age >= 900 && gain < 1.08);
      } else {
        exit = gain <= 0.9 || gain >= 1.22 || age >= 1500 || (age >= 500 && gain < 1.03);
      }
      if (exit) {
        const clientId = `s${++orderSeq}`;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: clientId,
        });
        orderMint.set(clientId, mint);
        info.selling = true;
      }
    }

    if (entriesDone >= MAX_ENTRIES) return orders;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const tryBuy = (mint: string, stake: bigint, kind: Held['kind'], price: number): boolean => {
      if (slotsFree <= 0 || orders.length >= budget || freeCash < stake + tx) return false;
      const clientId = `b${++orderSeq}`;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: clientId,
      });
      orderMint.set(clientId, mint);
      held.set(mint, { kind, entryPrice: price, entrySlot: slot, peakPrice: price, selling: false });
      freeCash -= stake + tx;
      slotsFree -= 1;
      entriesDone += 1;
      return true;
    };

    // Primary candidates, ranked by net inflow relative to reserves.
    const candidates: { score: number; mint: string; stake: bigint; price: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (coin.createdSlot === null || slot - coin.createdSlot > MAX_AGE_SLOTS) continue;
      if (coin.trades < MIN_TRADES || !coin.firstPrice) continue;
      const real = curve.real_quote_reserves;
      const hit = CROSS_LEVELS_SOL.filter(
        (lv) =>
          coin.prevReal < BigInt(lv) * LAMPORTS_PER_SOL &&
          real >= BigInt(lv) * LAMPORTS_PER_SOL &&
          real <= BigInt(Math.floor(lv * MAX_OVERSHOOT * 1000)) * (LAMPORTS_PER_SOL / 1000n) &&
          !coin.crossed.has(lv),
      );
      if (hit.length === 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const up = price / coin.firstPrice;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      const { buy, sell, buyers } = flowStats(coin, slot);
      if (buyers < MIN_BUYERS) continue;
      if (buy - sell < MIN_NET_FLOW_SOL * SOL) continue;
      if (buy + sell <= 0 || buy / (buy + sell) < MIN_BUY_SHARE) continue;
      const cap = state.maxBuyLamports(mint);
      const stake = STAKE_LAMPORTS < (cap * 65n) / 100n ? STAKE_LAMPORTS : (cap * 65n) / 100n;
      if (stake < MIN_STAKE_LAMPORTS) continue;
      for (const lv of hit) coin.crossed.add(lv);
      candidates.push({ score: (buy - sell) / Math.max(Number(real), 1), mint, stake, price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) tryBuy(c.mint, c.stake, 'primary', c.price);

    // Pace module: only when entries are behind the guardrail schedule, and
    // never taking the last free slot (a primary entry may need it).
    const elapsed = slot - (firstSlot ?? slot);
    const paceTarget = Math.min(
      PACE_TARGET_ENTRIES,
      Math.floor((elapsed / PACE_WINDOW_SLOTS) * PACE_TARGET_ENTRIES) + 2,
    );
    if (entriesDone < paceTarget && slotsFree > 1) {
      for (const mint of touched) {
        if (entriesDone >= paceTarget || slotsFree <= 1 || orders.length >= budget) break;
        if (held.has(mint) || state.positions.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        if (coin.createdSlot === null || slot - coin.createdSlot > FILLER_MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < FILLER_MIN_REAL_SOL || realSol > FILLER_MAX_REAL_SOL) continue;
        if (!coin.firstPrice) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const up = price / coin.firstPrice;
        if (up < 0.9 || up > 2.5) continue;
        const { buy, sell, buyers } = flowStats(coin, slot);
        if (buyers < FILLER_MIN_BUYERS || buy + sell <= 0 || buy / (buy + sell) < 0.55) continue;
        const cap = state.maxBuyLamports(mint);
        const stake =
          FILLER_STAKE_LAMPORTS < (cap * 65n) / 100n ? FILLER_STAKE_LAMPORTS : (cap * 65n) / 100n;
        if (stake < FILLER_MIN_STAKE_LAMPORTS) continue;
        tryBuy(mint, stake, 'filler', price);
      }
    }

    // Remember reserve levels for next batch's crossing test.
    for (const mint of touched) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin && curve) coin.prevReal = curve.real_quote_reserves;
    }
    return orders;
  },
});
