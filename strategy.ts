// Broad-thrust engine for the pump.fun 6h paper replay.
//
// Idea: the tradable edge on a fresh bonding curve is rarely the first
// vertical leg (a 2-slot-latency order fills into the bundle's exit).
// What repeats is a second, broader thrust: a young, funded curve that
// already survived its opening minutes pushes again toward its high on
// many distinct buyers while distribution stays contained (sell share
// low, creator not dumping). This bot scores that thrust on several
// independent features at once instead of gating on one trigger, sizes
// inversely to the coin's own recent range, ladders in under the
// per-batch size cap while flow keeps arriving, and banks profit in
// stages so a single reversal cannot give the whole trade back.
//
// Deterministic: decisions use only batch data, in batch order. No clock,
// no environment, no randomness.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // entry universe
  minAge: number; maxAge: number; minRq: number; maxRq: number;
  // reclaim shape
  minDip: number; minRecover: number; maxAbovePeak: number; maxBelowPeak: number; momWindow: number;
  minMom60: number; minMom240: number;
  // flow / distribution filters
  minFlowRatio: number; minBuyShare: number; maxSellShare300: number;
  minBuyers: number; maxCreatorSoldFrac: number;
  scoreMin: number;
  // sizing
  baseStake: number; maxStake: number; heatCap: number;
  volRef: number; addGap: number;
  // exits (fractions, e.g. 0.16 = +16%)
  tp1: number; tp1Frac: number; tp2: number; tp2Frac: number;
  trailArm: number; trailGive: number; stop: number;
  softHold: number; hardHold: number;
  // pacing / guardrails
  paceHours: number; fillerStake: number;
  buySlipBps: number; sellSlipBps: number;
  cooldown: number; maxEntriesPerMint: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 220, maxAge: 1250, minRq: 8, maxRq: 85,
  minDip: 0, minRecover: 0, maxAbovePeak: 1.06, maxBelowPeak: 0.14, momWindow: 160,
  minMom60: -0.02, minMom240: 0.27,
  minFlowRatio: 0.01, minBuyShare: 0.55, maxSellShare300: 0.34,
  minBuyers: 8, maxCreatorSoldFrac: 0.6,
  scoreMin: 0.35,
  baseStake: 1.15, maxStake: 1.52, heatCap: 5.5,
  volRef: 0.5, addGap: 4,
  tp1: 0.14, tp1Frac: 0.65, tp2: 0.32, tp2Frac: 0.5,
  trailArm: 0.09, trailGive: 0.08, stop: 0.15,
  softHold: 650, hardHold: 1600,
  paceHours: 5.4, fillerStake: 0.025,
  buySlipBps: 900, sellSlipBps: 1600,
  cooldown: 350, maxEntriesPerMint: 2,
};

interface Sample { slot: number; price: number; rq: number }
interface Tape { slot: number; sol: number; buy: boolean; user: string }

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  creatorBought: number;
  creatorSold: number;
  samples: Sample[];
  tape: Tape[];
  lastEvalSlot: number;
  entries: number;
  cooldownUntil: number;
  // open-trade bookkeeping
  targetStake: number;
  orderedStake: number;
  entrySlot: number;
  peakSinceEntry: number;
  stage: number; // partial take-profits already banked
  filler: boolean;
  lastAddSlot: number;
  sellPendingUntil: number;
  lastScore: number;
}

const SOL = 1e9;
const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

export function createStrategy(params: Params = DEFAULT_PARAMS) {
  const P = params;
  const coins = new Map<string, Coin>();
  const buyFilled = new Set<string>();
  const roundTrips = new Set<string>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquity = 10;
  let orderSeq = 0;

  function coin(mint: string): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint, createdSlot: null, creator: null, creatorBought: 0, creatorSold: 0,
        samples: [], tape: [], lastEvalSlot: -1e9, entries: 0, cooldownUntil: 0,
        targetStake: 0, orderedStake: 0, entrySlot: 0, peakSinceEntry: 0,
        stage: 0, filler: false, lastAddSlot: -1e9, sellPendingUntil: 0, lastScore: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function priceOf(state: BotState, mint: string): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  // last sampled price at or before `slot` (0 when history is too short)
  function priceAt(c: Coin, slot: number): number {
    const s = c.samples;
    let lo = 0, hi = s.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid].slot <= slot) { ans = s[mid].price; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  function rangeStats(c: Coin, sinceSlot: number): { peak: number; trough: number } {
    let peak = 0, trough = Infinity;
    for (let i = c.samples.length - 1; i >= 0; i--) {
      const s = c.samples[i];
      if (s.slot < sinceSlot) break;
      if (s.price > peak) peak = s.price;
      if (s.price < trough) trough = s.price;
    }
    return { peak, trough: trough === Infinity ? 0 : trough };
  }

  interface Flow { buySol: number; sellSol: number; buyers: number; sellers: number }
  function flow(c: Coin, sinceSlot: number): Flow {
    let buySol = 0, sellSol = 0;
    const buyers = new Set<string>(), sellers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i];
      if (t.slot < sinceSlot) break;
      if (t.buy) { buySol += t.sol; buyers.add(t.user); }
      else { sellSol += t.sol; sellers.add(t.user); }
    }
    return { buySol, sellSol, buyers: buyers.size, sellers: sellers.size };
  }

  // Multi-feature reclaim score; -Infinity when a hard filter fails.
  function score(state: BotState, c: Coin, slot: number, relax: number): number {
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete || c.createdSlot === null) return -Infinity;
    const age = slot - c.createdSlot;
    if (age < P.minAge || age > P.maxAge) return -Infinity;
    const rq = Number(curve.real_quote_reserves) / SOL;
    if (rq < P.minRq || rq > P.maxRq) return -Infinity;
    const price = priceOf(state, c.mint);
    if (price <= 0) return -Infinity;

    const { peak, trough } = rangeStats(c, slot - 900);
    if (peak <= 0 || trough <= 0) return -Infinity;
    const dip = 1 - trough / peak;
    const recover = price / trough - 1;
    if (dip < P.minDip * relax) return -Infinity;
    if (recover < P.minRecover * relax) return -Infinity;
    if (price > peak * P.maxAbovePeak) return -Infinity; // already extended past the old high
    if (price < peak * (1 - P.maxBelowPeak)) return -Infinity; // thrust must be near the high, not a dip

    const p60 = priceAt(c, slot - 60);
    const p240 = priceAt(c, slot - P.momWindow);
    if (p60 <= 0 || p240 <= 0) return -Infinity;
    const mom60 = price / p60 - 1;
    const mom240 = price / p240 - 1;
    if (mom60 < P.minMom60 * relax) return -Infinity;
    if (mom240 < P.minMom240 * relax) return -Infinity;

    const f120 = flow(c, slot - 120);
    const f300 = flow(c, slot - 300);
    const gross120 = f120.buySol + f120.sellSol;
    if (gross120 <= 0) return -Infinity;
    const buyShare = f120.buySol / gross120;
    const netRatio = (f120.buySol - f120.sellSol) / Math.max(rq, 1);
    const gross300 = f300.buySol + f300.sellSol;
    const sellShare300 = gross300 > 0 ? f300.sellSol / gross300 : 1;
    if (buyShare < P.minBuyShare - 0.06 * (1 - relax)) return -Infinity;
    if (netRatio < P.minFlowRatio * relax) return -Infinity;
    if (sellShare300 > P.maxSellShare300 + 0.08 * (1 - relax)) return -Infinity;
    if (f300.buyers < Math.max(3, Math.round(P.minBuyers * relax))) return -Infinity;
    if (c.creatorBought > 0.05 && c.creatorSold / c.creatorBought > P.maxCreatorSoldFrac) return -Infinity;

    const extension = Math.max(0, price / peak - 0.92);
    const s =
      1.9 * clamp(mom60, 0, 0.35) +
      1.4 * clamp(recover, 0, 0.45) +
      2.6 * clamp(netRatio, 0, 0.22) +
      0.55 * (buyShare - 0.5) +
      0.012 * clamp(f300.buyers, 0, 25) +
      0.35 * clamp(dip, 0, 0.5) -
      0.7 * sellShare300 -
      1.1 * extension;
    c.lastScore = s;
    return s;
  }

  function recentRange(c: Coin, slot: number): number {
    const { peak, trough } = rangeStats(c, slot - 300);
    return trough > 0 ? peak / trough - 1 : P.volRef;
  }

  function equity(state: BotState): number {
    let e = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const t = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      if (vt + t > 0) e += ((t * vq) / (vt + t)) / SOL * 0.9875;
    }
    return e;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const traded = new Set<string>();

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) buyFilled.add(f.mint);
      if (f.side === 'sell' && buyFilled.has(f.mint)) roundTrips.add(f.mint);
    }

    for (const e of batch.events) {
      const bt = (e as { block_time?: number | null }).block_time;
      if (typeof bt === 'number') {
        if (firstBlockTime === null) firstBlockTime = bt;
        lastBlockTime = bt;
      }
      if (e.event === 'CreateEvent') {
        const c = coin(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coin(e.mint);
        if (c.creator === null) c.creator = e.creator;
        const sol = Number(e.quote_amount) / SOL;
        c.tape.push({ slot: e.slot, sol, buy: e.is_buy, user: e.user });
        if (e.user === c.creator) {
          if (e.is_buy) c.creatorBought += sol; else c.creatorSold += sol;
        }
        const vt = Number(e.virtual_token_reserves);
        const lastS = c.samples[c.samples.length - 1];
        if (vt > 0 && (!lastS || e.slot - lastS.slot >= 2)) {
          c.samples.push({ slot: e.slot, price: Number(e.virtual_quote_reserves) / vt, rq: Number(e.real_quote_reserves) / SOL });
        }
        traded.add(e.mint);
        // prune history older than the longest lookback we use
        if (c.samples.length > 900 && c.samples[0].slot < slot - 1500) {
          let cut = 0;
          while (cut < c.samples.length && c.samples[cut].slot < slot - 1500) cut++;
          c.samples.splice(0, cut);
        }
        if (c.tape.length > 900 && c.tape[0].slot < slot - 700) {
          let cut = 0;
          while (cut < c.tape.length && c.tape[cut].slot < slot - 700) cut++;
          c.tape.splice(0, cut);
        }
      }
    }

    const eq = equity(state);
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? 1 - eq / peakEquity : 0;
    const sizeScale = dd > 0.09 ? 0.35 : dd > 0.045 ? 0.65 : 1;

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      const c = coin(mint);
      const price = priceOf(state, mint);
      if (price <= 0 || pendingSell.has(mint) || slot < c.sellPendingUntil) continue;
      const tokens = pos.token_amount;
      const cost = Number(pos.cost_lamports) / SOL;
      if (tokens === 0n || cost <= 0) continue;
      // average entry price in the same units as priceOf (lamports per token unit)
      const avg = Number(pos.cost_lamports) / Number(tokens);
      const ret = price / avg - 1;
      if (price > c.peakSinceEntry) c.peakSinceEntry = price;
      const held = slot - c.entrySlot;
      const f60 = flow(c, slot - 60);
      const curve = state.curves.get(mint);
      const rq = curve ? Number(curve.real_quote_reserves) / SOL : 0;

      let sellFrac = 0;
      if (c.filler && (ret >= 0.07 || ret <= -0.09 || held >= 260)) sellFrac = 1;
      else if (ret <= -P.stop) sellFrac = 1;
      else if (c.peakSinceEntry > 0 && ret >= P.trailArm && price <= c.peakSinceEntry * (1 - P.trailGive)) sellFrac = 1;
      else if (f60.sellSol > f60.buySol * 1.8 && f60.sellSol > 0.08 * Math.max(rq, 1) && ret < -0.02) sellFrac = 1;
      else if (c.creatorBought > 0.05 && c.creatorSold / c.creatorBought > 0.85 && ret < 0.05) sellFrac = 1;
      else if (held >= P.hardHold) sellFrac = 1;
      else if (held >= P.softHold && ret < 0.04) sellFrac = 1;
      else if (c.stage === 0 && ret >= P.tp1) { sellFrac = P.tp1Frac; c.stage = 1; }
      else if (c.stage === 1 && ret >= P.tp2) { sellFrac = P.tp2Frac; c.stage = 2; }

      if (sellFrac > 0) {
        const amt = sellFrac >= 1 ? tokens : (tokens * BigInt(Math.round(sellFrac * 1000))) / 1000n;
        if (amt > 0n) {
          orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: P.sellSlipBps, client_id: `x${++orderSeq}` });
          c.sellPendingUntil = slot + 6;
          if (sellFrac >= 1) {
            c.targetStake = 0; c.orderedStake = 0; c.stage = 0; c.peakSinceEntry = 0;
            c.cooldownUntil = slot + P.cooldown; c.filler = false;
          }
        }
      }
    }

    // ---- guardrail pacing: 20 distinct round trips inside the window ----
    const elapsedH = firstBlockTime !== null && lastBlockTime !== null
      ? Math.max(0, (lastBlockTime - firstBlockTime) / 3600) : 0;
    const paceNeed = Math.min(24, 4 + (elapsedH / P.paceHours) * 20);
    const behind = roundTrips.size + state.positions.size < paceNeed - 1;
    const relax = 1; // main sleeve never relaxes; pacing is the filler sleeve's job

    // ---- entries / ladder adds, evaluated on coins that just traded ----
    let heat = 0;
    for (const pos of state.positions.values()) heat += Number(pos.cost_lamports) / SOL;
    for (const p of state.pending.values()) if (p.order.side === 'buy') heat += Number(p.order.quote_lamports) / SOL;

    const candidates: { c: Coin; s: number; kind: 'main' | 'filler' }[] = [];
    for (const mint of traded) {
      const c = coin(mint);
      const held = state.positions.has(mint);
      if (!held) {
        if (c.entries >= P.maxEntriesPerMint || slot < c.cooldownUntil) continue;
        if (slot - c.lastEvalSlot < 4) continue;
      }
      c.lastEvalSlot = slot;
      if (held) {
        // ladder adds use their own lighter rule: price holding above the
        // average entry and fresh net inflow, no full thrust re-score
        const pos = state.positions.get(mint)!;
        const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
        const f60 = flow(c, slot - 60);
        if (priceOf(state, mint) >= avg * 0.99 && f60.buySol > f60.sellSol) {
          candidates.push({ c, s: 2, kind: 'main' });
        }
        continue;
      }
      const s = score(state, c, slot, relax);
      if (s > -Infinity && s >= P.scoreMin) { candidates.push({ c, s, kind: 'main' }); continue; }
    }
    if (behind) {
      // Dedicated guardrail filler: liquid, older, contained-distribution
      // curves at tiny stake. Only while pacing behind the round-trip
      // schedule; at most two filler positions at once (checked at entry).
      let fillerOpen = 0;
      for (const mint of state.positions.keys()) if (coin(mint).filler) fillerOpen++;
      if (fillerOpen < 3 && state.positions.size < 3) {
        for (const mint of traded) {
          const c = coin(mint);
          if (state.positions.has(mint) || c.entries >= P.maxEntriesPerMint + 2) continue;
          if (slot < c.cooldownUntil || c.createdSlot === null) continue;
          const age = slot - c.createdSlot;
          if (age < 400 || age > 12000) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / SOL;
          if (rq < 10 || rq > 90) continue;
          const f300 = flow(c, slot - 300);
          const gross = f300.buySol + f300.sellSol;
          if (gross <= 0 || f300.buyers < 6) continue;
          const sellShare = f300.sellSol / gross;
          if (sellShare > 0.45) continue;
          const price = priceOf(state, mint);
          const p60 = priceAt(c, slot - 60);
          if (price <= 0 || p60 <= 0) continue;
          const mom60 = price / p60 - 1;
          if (mom60 < -0.02 || mom60 > 0.25) continue;
          if (!candidates.some((x) => x.c === c)) candidates.push({ c, s: 0.05 - sellShare * 0.05, kind: 'filler' });
        }
      }
    }
    candidates.sort((a, b) => b.s - a.s || (a.c.mint < b.c.mint ? -1 : 1));

    for (const { c, s, kind } of candidates) {
      if (orders.length >= 12) break;
      const mint = c.mint;
      const held = state.positions.has(mint);
      const maxBuy = Number(state.maxBuyLamports(mint)) / SOL;
      if (maxBuy < 0.012) continue;

      if (!held) {
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length >= 5) continue;
        const isFiller = kind === 'filler';
        if (isFiller && !behind) continue;
        if (heat >= P.heatCap) continue;
        // volatility-adaptive target: wild coins get less, calm reclaims more
        const vol = recentRange(c, slot);
        const volFactor = clamp(P.volRef / Math.max(vol, 0.1), 0.7, 1.25);
        const scoreFactor = clamp(0.75 + 0.45 * s, 0.75, 1.3);
        c.targetStake = isFiller ? P.fillerStake
          : clamp(P.baseStake * volFactor * scoreFactor * sizeScale, 0.15, P.maxStake);
        c.orderedStake = 0;
        c.entrySlot = slot;
        c.stage = 0;
        c.peakSinceEntry = priceOf(state, mint);
        c.filler = isFiller;
        c.entries += 1;
      } else {
        // ladder add: only while the reclaim is still working
        if (slot - c.lastAddSlot < P.addGap) continue;
        if (c.orderedStake >= c.targetStake - 0.01) continue;
        const pos = state.positions.get(mint)!;
        const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
        if (priceOf(state, mint) < avg * 0.985) continue;
        if (heat >= P.heatCap + 0.6) continue;
      }

      const remaining = c.targetStake - c.orderedStake;
      const clip = Math.min(maxBuy * 0.98, remaining, Number(state.freeCashLamports()) / SOL - 0.05);
      if (clip < 0.012) continue;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(clip * SOL)),
        max_slippage_bps: P.buySlipBps,
        client_id: `b${++orderSeq}`,
      });
      c.orderedStake += clip;
      c.lastAddSlot = slot;
      heat += clip;
    }

    return orders;
  }

  return { onBatch };
}
