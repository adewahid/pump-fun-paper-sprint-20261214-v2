// Patient momentum with mechanical exits — Pump.fun 6H Paper Sprint (Dec 14).
//
// Paper money only: this bot speaks agent-fun/replay/v2 to the make.fun replay
// harness (hello / batch / orders, one reply per batch, decided on a slot and
// filled latency_slots later). It never touches a wallet or the network.
//
// Idea: most pump.fun coins die, so the edge is loss control, not prediction.
// Enter only coins that already show broad, sustained buy flow and real SOL
// in the curve (so the 1%-of-real-reserve order cap still allows a meaningful
// size), in small fixed stakes, at most five at once. Every exit is decided
// before entry: a hard stop, a take-profit, a trailing give-back cap once a
// trade is well in profit, a time stop that recycles dead capital, and a
// flow-collapse exit when sellers take over. Guardrails need round trips of
// at least 0.01 SOL on at least 20 coins, so the bot prefers fresh mints,
// keeps stakes well above that floor, and loosens its entry filters if the
// distinct-coin pace falls behind the 6-hour window. Fully deterministic:
// no clock, no environment, no Math.random — only batch slots and events.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- sizing and portfolio caps -------------------------------------------
const TARGET_STAKE_SOL = 0.5; // never all-in: 5 x 0.5 = 2.5 of 10 SOL max
const MIN_STAKE_SOL = 0.03; // comfortably above the 0.01 SOL guardrail floor
const MAX_CONCURRENT = 5; // also hello.caps.max_open_positions
const ENTRY_SPACING_SLOTS = 12; // no correlated cluster entries in one burst
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500; // exits must fill even while price falls

// ---- entry filters (patient momentum, liquid coins only) ------------------
const MIN_AGE_SLOTS = 100; // skip the first ~40s of sniper chaos
const MAX_AGE_SLOTS = 12000; // ~80 min: older than that, momentum is stale
const MIN_REAL_SOL = 3; // real reserve: liquidity + order-cap headroom
const MAX_REAL_SOL = 48; // near completion the remaining upside shrinks
const MIN_TRADES = 25;
const MIN_BUYERS = 12; // broad flow, not one wallet painting the tape
const MIN_BUY_SHARE = 0.62; // decayed recent buy share of volume
const MIN_RECENT_BUY_SOL = 0.8; // decayed recent buy volume
const MIN_MOMENTUM = 0.08; // price vs ~300 slots ago
const MAX_MOMENTUM = 1.2; // already parabolic: do not chase
const MAX_PULLBACK_FROM_PEAK = 0.25; // not a dead-cat bounce
const ACTIVE_WITHIN_SLOTS = 30; // traded very recently

// ---- mechanical exits ------------------------------------------------------
const STOP_LOSS = -0.22;
const TAKE_PROFIT = 0.9;
const TRAIL_ARM = 0.45; // peak profit that arms the trailing exit
const TRAIL_GIVEBACK = 0.28; // sell after giving back 28% from peak value
const TRAIL_FLOOR = 0.15; // or if profit round-trips down to +15%
const TIME_STOP_SLOTS = 4500; // ~30 min flat-ish: recycle the slot
const HARD_TIME_STOP_SLOTS = 9000; // ~60 min: out regardless
const DEAD_SLOTS = 600; // no trades for ~4 min while held: salvage
const FLOW_EXIT_SELL_SHARE = 0.7;
const FLOW_EXIT_MIN_VOL_SOL = 1.0;

// ---- session guards --------------------------------------------------------
const WINDOW_SLOTS = 54000; // the 6-hour final window at ~0.4s per slot
const STOP_NEW_AFTER = 50000; // no fresh entries in the last stretch
const FLATTEN_AFTER = 53200; // realise everything before the window ends
const REENTRY_COOLDOWN_SLOTS = 3000;
const MAX_ENTRIES_PER_MINT = 2;
const DISTINCT_TARGET = 24; // guardrail is 20; aim a little past it

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  // Exponentially decayed recent flow (half-life ~350 slots).
  decaySlot: number;
  buyVol: number;
  sellVol: number;
  peakPrice: number;
  priceHist: { slot: number; price: number }[];
  entries: number;
  cooldownUntil: number;
}

interface Held {
  entrySlot: number;
  peakValueSol: number;
  costSol: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const distinctTraded = new Set<string>();
let firstSlot = -1;
let lastEntrySlot = -100000;
let realizedPnlSol = 0;
const openCost = new Map<string, number>();

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken); // lamports per token unit
}

function decay(coin: Coin, slot: number): void {
  const dt = slot - coin.decaySlot;
  if (dt <= 0) return;
  const f = Math.pow(0.5, dt / 350);
  coin.buyVol *= f;
  coin.sellVol *= f;
  coin.decaySlot = slot;
}

function priceAgo(coin: Coin, slot: number, back: number): number | null {
  const target = slot - back;
  let best: number | null = null;
  for (const p of coin.priceHist) {
    if (p.slot <= target) best = p.price;
    else break;
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold fills into realised PnL bookkeeping (buy cost vs sell proceeds).
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const quote = Number(BigInt(f.quote_lamports)) / SOL;
      if (f.side === 'buy') {
        openCost.set(f.mint, (openCost.get(f.mint) ?? 0) + quote);
        distinctTraded.add(f.mint);
      } else {
        const cost = openCost.get(f.mint) ?? 0;
        realizedPnlSol += quote - cost;
        openCost.delete(f.mint);
        held.delete(f.mint);
        const c = coins.get(f.mint);
        if (c) c.cooldownUntil = slot + REENTRY_COOLDOWN_SLOTS;
      }
    }

    // Update per-coin flow stats from this batch's events. The shim has
    // already folded reserves into state.curves; here we track flow.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            mint: e.mint, createdSlot: e.slot, firstSlot: slot,
            lastTradeSlot: slot, trades: 0, buyers: new Set(),
            decaySlot: slot, buyVol: 0, sellVol: 0, peakPrice: 0,
            priceHist: [], entries: 0, cooldownUntil: 0,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          mint: e.mint, createdSlot: null, firstSlot: slot,
          lastTradeSlot: slot, trades: 0, buyers: new Set(),
          decaySlot: slot, buyVol: 0, sellVol: 0, peakPrice: 0,
          priceHist: [], entries: 0, cooldownUntil: 0,
        };
        coins.set(e.mint, coin);
      }
      decay(coin, slot);
      const vol = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        coin.buyVol += vol;
        if (coin.buyers.size < 300) coin.buyers.add(e.user);
      } else {
        coin.sellVol += vol;
      }
      coin.trades += 1;
      coin.lastTradeSlot = slot;
      const curve = state.curves.get(e.mint);
      if (curve) {
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price > coin.peakPrice) coin.peakPrice = price;
        const hist = coin.priceHist;
        if (hist.length === 0 || slot - hist[hist.length - 1].slot >= 15) {
          hist.push({ slot, price });
          while (hist.length > 0 && slot - hist[0].slot > 2400) hist.shift();
        }
      }
    }

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: mechanical, decided before entry -------------------
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      let meta = held.get(mint);
      if (!meta) {
        meta = { entrySlot: slot, peakValueSol: 0, costSol: Number(pos.cost_lamports) / SOL };
        held.set(mint, meta);
      }
      if (!curve || curve.complete) continue; // harness closes completed curves
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Haircut the mark by the ~1.25% curve fee a sell will pay, so the
      // stop / take-profit / trailing thresholds judge net proceeds, not
      // the gross curve value the position will never quite realise.
      const valueSol = ((Number(pos.token_amount) * price) / SOL) * 0.9875;
      if (valueSol > meta.peakValueSol) meta.peakValueSol = valueSol;
      const costSol = Number(pos.cost_lamports) / SOL;
      const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
      const peakPnl = costSol > 0 ? meta.peakValueSol / costSol - 1 : 0;
      const heldSlots = slot - meta.entrySlot;
      if (coin) decay(coin, slot);
      const flowVol = coin ? coin.buyVol + coin.sellVol : 0;
      const sellShare = flowVol > 0 && coin ? coin.sellVol / flowVol : 0;
      const realSol = Number(curve.real_quote_reserves) / SOL;

      let exit = false;
      if (elapsed >= FLATTEN_AFTER) exit = true;
      else if (pnl <= STOP_LOSS) exit = true;
      else if (pnl >= TAKE_PROFIT) exit = true;
      else if (peakPnl >= TRAIL_ARM &&
        (valueSol <= meta.peakValueSol * (1 - TRAIL_GIVEBACK) || pnl <= TRAIL_FLOOR)) exit = true;
      else if (heldSlots >= HARD_TIME_STOP_SLOTS) exit = true;
      else if (heldSlots >= TIME_STOP_SLOTS && pnl < 0.1) exit = true;
      else if (coin && slot - coin.lastTradeSlot >= DEAD_SLOTS && heldSlots >= DEAD_SLOTS) exit = true;
      else if (realSol < 1.5 && pnl < 0 && heldSlots >= 150) exit = true;
      else if (heldSlots >= 150 && sellShare >= FLOW_EXIT_SELL_SHARE &&
        flowVol >= FLOW_EXIT_MIN_VOL_SOL && pnl < 0.2) exit = true;

      if (exit) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingSell.add(mint);
      }
    }

    // ---- entries: patient momentum, small stakes, capped concurrency -----
    const slotsFree = Math.min(MAX_CONCURRENT, state.hello.caps.max_open_positions) -
      state.committedPositionCount();
    const mayEnter = slotsFree > 0 && orders.length < maxOrders &&
      elapsed < STOP_NEW_AFTER && slot - lastEntrySlot >= ENTRY_SPACING_SLOTS &&
      realizedPnlSol > -2.5;
    if (mayEnter) {
      // Pace check: if distinct round trips lag the window, loosen filters
      // one notch so the 20-coin guardrail is never the reason we rank low.
      const paceNeeded = DISTINCT_TARGET * Math.min(1, elapsed / (WINDOW_SLOTS * 0.8));
      const behind = distinctTraded.size + state.committedPositionCount() < paceNeeded - 2;
      const minBuyShare = behind ? 0.55 : MIN_BUY_SHARE;
      const minBuyers = behind ? 8 : MIN_BUYERS;
      const minTrades = behind ? 15 : MIN_TRADES;
      const minReal = behind ? 2 : MIN_REAL_SOL;
      const stakeCap = realizedPnlSol < -1.2 ? TARGET_STAKE_SOL / 2 : TARGET_STAKE_SOL;

      interface Cand { mint: string; score: number; stakeSol: number }
      const cands: Cand[] = [];
      for (const coin of coins.values()) {
        if (state.positions.has(coin.mint) || pendingBuy.has(coin.mint)) continue;
        if (coin.entries >= MAX_ENTRIES_PER_MINT || slot < coin.cooldownUntil) continue;
        if (distinctTraded.size < 20 && distinctTraded.has(coin.mint)) continue;
        const age = slot - (coin.createdSlot ?? coin.firstSlot);
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        if (slot - coin.lastTradeSlot > ACTIVE_WITHIN_SLOTS) continue;
        if (coin.trades < minTrades || coin.buyers.size < minBuyers) continue;
        const curve = state.curves.get(coin.mint);
        if (!curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < minReal || realSol > MAX_REAL_SOL) continue;
        decay(coin, slot);
        const flowVol = coin.buyVol + coin.sellVol;
        if (flowVol <= 0 || coin.buyVol < MIN_RECENT_BUY_SOL * (behind ? 0.6 : 1)) continue;
        const buyShare = coin.buyVol / flowVol;
        if (buyShare < minBuyShare) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || coin.peakPrice <= 0) continue;
        if (price < coin.peakPrice * (1 - MAX_PULLBACK_FROM_PEAK)) continue;
        const then = priceAgo(coin, slot, 300);
        if (then === null || then <= 0) continue;
        const momentum = price / then - 1;
        if (momentum < (behind ? 0.03 : MIN_MOMENTUM) || momentum > MAX_MOMENTUM) continue;
        const recent = priceAgo(coin, slot, 60);
        if (recent !== null && recent > 0 && price / recent - 1 < -0.08) continue;
        const capSol = Number(state.maxBuyLamports(coin.mint)) / SOL;
        const stakeSol = Math.min(stakeCap, capSol * 0.95,
          Number(state.freeCashLamports()) / SOL * 0.15);
        // Robustness guard (revision): a single malformed curve or cash
        // figure must never poison the whole batch. NaN/Infinity would
        // slip past the MIN_STAKE comparison below (every NaN comparison
        // is false) and then throw inside BigInt(Math.floor(...)) when
        // the order is built, losing exits queued earlier in this batch.
        // Rejecting non-finite stakes here keeps one bad coin from
        // aborting the reply, at zero cost to the strategy: a finite
        // stake is the only kind that could ever have filled anyway.
        if (!Number.isFinite(stakeSol) || !Number.isFinite(price)) continue;
        if (stakeSol < MIN_STAKE_SOL) continue;
        const score = buyShare * Math.log1p(coin.buyVol) *
          (1 + Math.min(momentum, 0.6)) * Math.log1p(realSol);
        cands.push({ mint: coin.mint, score, stakeSol });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      const best = cands[0];
      if (best) {
        const coin = coins.get(best.mint);
        if (coin) coin.entries += 1;
        lastEntrySlot = slot;
        orders.push({
          side: 'buy', mint: best.mint,
          quote_lamports: BigInt(Math.floor(best.stakeSol * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      }
    }

    // Prune stale coin stats occasionally so memory stays flat over 6 hours.
    if (batch.seq % 2000 === 1999) {
      for (const [mint, coin] of coins) {
        if (!state.positions.has(mint) && slot - coin.lastTradeSlot > 20000) {
          coins.delete(mint);
        }
      }
    }
    return orders;
  },
});
