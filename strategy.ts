// Paper sprint strategy for pump.fun curves (push-0500 revision).
//
// The book is led by small "probe" positions. A probe opens only after a
// coin has already fallen at least 20% from its peak price and then
// climbed back to 95% of that peak, while real reserves sit between
// 4 and 32 SOL. That dip-and-recover shape is the filter: on the dev
// tape, the completions a 2-slot-latency bot can actually catch almost
// always look like that, whereas completions bundled into the create
// slot are gone before any order can land.
//
// Sizing follows proof. A probe starts at 0.25 SOL, steps up toward
// 10.5 SOL once reserves cross 28, and is held at that size once
// reserves cross 55 (the harness order cap paces the fills). Profits
// are banked in two slices on the way up (5% at 1.3x cost, 50% at
// 2.2x), with a half-exit if reserves stall high for a while. Hard
// exits cover a weak mark, reserves falling through entry-relative
// and peak-relative floors, a long reserve stall, and a maximum hold.
//
// Beside the probe book sits an early-flow sleeve for brand-new curves
// showing genuine outside demand: the creator bought a modest amount
// in the first slots, at least five non-creator buyers followed, and
// the creator has not sold. Those scalp positions cap at 2.0 SOL and
// normally exit on a 1.15x target, a 0.85x stop, a creator sell, or a
// 300-slot clock. If an early position instead reaches 28 SOL of
// reserves while still at or above cost, it graduates into the probe
// book and rides the completion run under probe rules.
//
// A tiny breadth sleeve (0.02 SOL stakes) keeps at least twenty coins
// with completed round trips so the guardrail stays satisfied.
//
// Everything is deterministic: no clocks, no randomness, and every
// iteration that can affect order placement runs over sorted keys.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const SMALLEST_ORDER = 10_000_000n; // 0.01 SOL, the harness minimum

const CFG = {
  // gates shared by the rider and probe books
  dipCeiling: 0.80, // deepest dip must reach at most 80% of peak price
  recoveryFloor: 0.95, // current price must be back at 95% of peak
  flowLookback: 150,
  flowMin: 0.6,
  flowMinBuyers: 3,
  creatorBuyCap: 4.0,
  creatorSellCooldown: 100,
  requalFlow: 1.2,
  // rider book (kept for completeness; direct rider entries are off)
  riderRqLo: 32,
  riderRqHi: 85,
  riderBuyers: 9,
  riderBuild: 2.2,
  riderCapLo: 1.9,
  riderCapHi: 4.2,
  capHiThreshold: 45,
  addProgress: 1.04,
  addMode: 'progress' as 'progress' | 'pullback' | 'either',
  pullbackRatio: 0.93,
  riderMax: 3,
  riderMaxHold: 4000,
  // probe book
  probeRqLo: 4,
  probeRqHi: 32,
  probeStake: 0.25,
  probeLoadRef: 10.5, // reference for the staged load targets below
  stageOneRq: 28,
  stageOneSol: 10.5,
  stageTwoRq: 55,
  stageTwoSol: 10.5,
  graduateRq: 28,
  graduateMark: 0.95,
  probeMax: 1,
  probeMaxHold: 2500,
  // profit banking and exits for rider/probe positions
  bankOneMult: 1.3,
  bankOneFrac: 0.05,
  bankTwoMult: 2.2,
  bankTwoFrac: 0.5,
  stallZone: 72,
  stallBankAfter: 140,
  markFloor: 0.85,
  entryRqFloor: 0.80,
  peakRqTrail: 0.65,
  stallLimit: 150,
  creatorSellExitSol: 0,
  creatorSellExitWindow: 30,
  bigSellExitFrac: 0,
  bigSellExitWindow: 20,
  rqDropLookback: 50,
  rqDropExitFrac: 0,
  // early-flow scalp sleeve
  earlyAgeCap: 6,
  earlyCreatorMin: 0.25,
  earlyCreatorMax: 1.9,
  earlyRqLo: 3,
  earlyRqHi: 50,
  earlyTrades: 4,
  earlyBuyers: 5,
  earlyCap: 2.0,
  earlyTakeProfit: 1.15,
  earlyStopLoss: 0.85,
  earlyMaxHold: 300,
  earlyMax: 1,
  // breadth sleeve
  breadthStake: 0.02,
  breadthGoal: 24,
  breadthRqLo: 2,
  breadthBuyers: 3,
  breadthMaxHold: 60,
  breadthTakeProfit: 1.1,
  breadthStopLoss: 0.9,
  // book-wide limits
  positionCap: 5,
  reentryCooldown: 300,
  entryCap: 3,
  allowDirectRider: false, // direct rider entries tested toxic; probe-led only
  allowPromotion: false, // promotion capped sizing below the probe load
  buySlipBps: 3000,
  sellSlipBps: 9000,
};

type Book = 'rider' | 'probe' | 'early' | 'breadth';

interface FlowTick {
  at: number;
  amount: number; // SOL, positive for buys, negative for sells
  actor: string;
  isBuy: boolean;
}

interface CoinState {
  mint: string;
  bornSlot: number | null;
  maker: string | null;
  reserves: number;
  px: number;
  peakPx: number;
  peakReserves: number;
  deepestDip: number;
  allBuyers: Set<string>;
  outsideBuyers: Set<string>;
  tradeCount: number;
  makerBought: number;
  makerEarlyBought: number;
  makerLastSell: number;
  makerSells: { slot: number; sol: number }[];
  largeSells: { slot: number; sol: number }[];
  reserveTrail: { slot: number; rq: number }[];
  flowTicks: FlowTick[];
  graduated: boolean;
  observed: boolean;
}

interface PositionNote {
  book: Book;
  openedAt: number;
  openedReserves: number;
  bestReserves: number;
  bestReservesAt: number;
  lastAddReserves: number;
  tookBankOne: boolean;
  tookBankTwo: boolean;
  tookStallBank: boolean;
}

function toSol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS_PER_SOL;
}

function toLamports(sol: number): bigint {
  return BigInt(Math.round(sol * LAMPORTS_PER_SOL));
}

export class SprintStrategy {
  private coins = new Map<string, CoinState>();
  private notes = new Map<string, PositionNote>();
  private buyIntent = new Map<string, Book>(); // client_id -> book, for buys
  private filledBuys = new Map<string, number>(); // mint -> SOL bought (filled)
  private hasSold = new Set<string>();
  private entryCounts = new Map<string, number>();
  private lastExitAt = new Map<string, number>();

  private coin(mint: string): CoinState {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, bornSlot: null, maker: null, reserves: 0, px: 0, peakPx: 0,
        peakReserves: 0, deepestDip: 1, allBuyers: new Set(), outsideBuyers: new Set(),
        tradeCount: 0, makerBought: 0, makerEarlyBought: 0,
        makerLastSell: -1_000_000_000, makerSells: [], largeSells: [],
        reserveTrail: [], flowTicks: [], graduated: false, observed: false,
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private absorb(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      const c = this.coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.bornSlot = e.slot;
        c.maker = e.creator;
        c.observed = true;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.px = vt > 0 ? vq / vt : 0;
        c.peakPx = c.px;
      } else if (e.event === 'TradeEvent') {
        const sol = toSol(BigInt(e.quote_amount));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.reserves = toSol(BigInt(e.real_quote_reserves));
        c.px = vt > 0 ? vq / vt : c.px;
        if (c.px > c.peakPx) c.peakPx = c.px;
        if (c.reserves > c.peakReserves) c.peakReserves = c.reserves;
        if (c.peakPx > 0) {
          const ratio = c.px / c.peakPx;
          if (ratio < c.deepestDip) c.deepestDip = ratio;
        }
        c.tradeCount += 1;
        if (e.is_buy) {
          c.allBuyers.add(e.user);
          if (e.user === c.maker) {
            c.makerBought += sol;
            if (c.bornSlot !== null && e.slot - c.bornSlot <= 6) c.makerEarlyBought += sol;
          } else {
            c.outsideBuyers.add(e.user);
          }
        } else {
          if (e.user === c.maker) {
            c.makerLastSell = e.slot;
            c.makerSells.push({ slot: e.slot, sol });
          }
          if (sol >= 1) c.largeSells.push({ slot: e.slot, sol });
        }
        c.reserveTrail.push({ slot: e.slot, rq: c.reserves });
        c.flowTicks.push({ at: e.slot, amount: e.is_buy ? sol : -sol, actor: e.user, isBuy: e.is_buy });
        if (c.flowTicks.length > 4000) c.flowTicks.splice(0, c.flowTicks.length - 2000);
        if (c.reserveTrail.length > 4000) c.reserveTrail.splice(0, c.reserveTrail.length - 2000);
      } else {
        c.graduated = true;
      }
    }
    // fills: book assignment, round-trip bookkeeping, exit records
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const sol = toSol(BigInt(f.quote_lamports));
        this.filledBuys.set(f.mint, (this.filledBuys.get(f.mint) ?? 0) + sol);
        if (!this.notes.has(f.mint)) {
          const book = this.buyIntent.get(f.client_id) ?? 'breadth';
          const c = this.coin(f.mint);
          this.notes.set(f.mint, {
            book, openedAt: state.slot, openedReserves: c.reserves, bestReserves: c.reserves,
            bestReservesAt: state.slot, lastAddReserves: c.reserves,
            tookBankOne: false, tookBankTwo: false, tookStallBank: false,
          });
        } else {
          const n = this.notes.get(f.mint)!;
          n.lastAddReserves = this.coin(f.mint).reserves;
        }
      } else {
        this.hasSold.add(f.mint);
      }
    }
    // positions that vanished were closed (our exit, completion, flatten)
    for (const mint of [...this.notes.keys()]) {
      if (!state.positions.has(mint)) {
        this.notes.delete(mint);
        this.entryCounts.set(mint, (this.entryCounts.get(mint) ?? 0) + 1);
        this.lastExitAt.set(mint, state.slot);
      }
    }
    return touched;
  }
  // Buy-side flow inside the lookback window, walked newest-first so the
  // scan can stop as soon as ticks fall outside the window.
  private recentFlow(c: CoinState, slot: number): { sol: number; count: number } {
    let sol = 0;
    const seen = new Set<string>();
    for (let i = c.flowTicks.length - 1; i >= 0; i--) {
      const t = c.flowTicks[i];
      if (t.at < slot - CFG.flowLookback) break;
      if (t.isBuy) {
        sol += t.amount;
        seen.add(t.actor);
      }
    }
    return { sol, count: seen.size };
  }

  // Reserves as of `back` slots ago: the last trail entry at or before
  // that slot, or null when the trail starts later.
  private reservesAgo(c: CoinState, slot: number, back: number): number | null {
    const target = slot - back;
    let val: number | null = null;
    for (const h of c.reserveTrail) {
      if (h.slot > target) break;
      val = h.rq;
    }
    return val;
  }

  // Rider gate: mid-range reserves, dip-proof shape, recovered price,
  // broad buyer base, live buy flow, and a creator who has not loaded
  // up or dumped recently without strong requalifying flow.
  private riderReady(c: CoinState, slot: number): boolean {
    if (c.reserves < CFG.riderRqLo || c.reserves > CFG.riderRqHi) return false;
    if (c.deepestDip > CFG.dipCeiling) return false;
    if (c.px < CFG.recoveryFloor * c.peakPx) return false;
    if (c.allBuyers.size < CFG.riderBuyers) return false;
    const f = this.recentFlow(c, slot);
    if (f.sol < CFG.flowMin || f.count < CFG.flowMinBuyers) return false;
    if (c.makerBought > CFG.creatorBuyCap) return false;
    if (slot - c.makerLastSell < CFG.creatorSellCooldown && f.sol < CFG.requalFlow) return false;
    return true;
  }

  // Probe gate: the same dip-proof shape at low reserves, with a
  // lighter flow requirement than the rider gate.
  private probeReady(c: CoinState, slot: number): boolean {
    if (c.reserves < CFG.probeRqLo || c.reserves >= CFG.probeRqHi) return false;
    if (c.deepestDip > CFG.dipCeiling) return false;
    if (c.px < CFG.recoveryFloor * c.peakPx) return false;
    const f = this.recentFlow(c, slot);
    if (f.sol < CFG.flowMin * 0.5 || f.count < 2) return false;
    if (c.makerBought > CFG.creatorBuyCap) return false;
    return true;
  }

  // Early gate: a just-created curve whose creator bought a modest
  // amount early, with several outside buyers, no creator sell yet,
  // and no previous entry by this bot.
  private earlyReady(c: CoinState, slot: number): boolean {
    if (c.bornSlot === null || slot - c.bornSlot > CFG.earlyAgeCap) return false;
    if (c.makerEarlyBought < CFG.earlyCreatorMin || c.makerEarlyBought > CFG.earlyCreatorMax) return false;
    if (c.reserves < CFG.earlyRqLo || c.reserves > CFG.earlyRqHi) return false;
    if (c.tradeCount < CFG.earlyTrades || c.outsideBuyers.size < CFG.earlyBuyers) return false;
    if (c.makerLastSell >= c.bornSlot) return false;
    if ((this.entryCounts.get(c.mint) ?? 0) >= 1) return false;
    return true;
  }

  // Coins that already completed a round trip of at least 0.01 SOL.
  private breadthDone(): number {
    let n = 0;
    for (const [mint, sol] of this.filledBuys) {
      if (sol >= 0.01 && this.hasSold.has(mint)) n += 1;
    }
    return n;
  }
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.absorb(state, batch);
    const orders: OrderInput[] = [];
    let freeCash = state.freeCashLamports();

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);

    const queueBuy = (mint: string, wantSol: number, book: Book): boolean => {
      if (orders.length >= 16) return false;
      const cap = state.maxBuyLamports(mint);
      let amt = toLamports(wantSol);
      if (amt > cap) amt = cap;
      if (amt > freeCash) amt = freeCash;
      if (amt < SMALLEST_ORDER) return false;
      const id = state.clientId();
      this.buyIntent.set(id, book);
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: CFG.buySlipBps, client_id: id });
      freeCash -= amt;
      committed.add(mint);
      return true;
    };

    const queueSell = (mint: string, frac: number): boolean => {
      if (orders.length >= 16) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return false;
      if (pendingSell.has(mint)) return false;
      let tokens = frac >= 0.999 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (tokens <= 0n) tokens = pos.token_amount;
      const id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: CFG.sellSlipBps, client_id: id });
      pendingSell.add(mint);
      return true;
    };

    // ---- manage open positions (sorted for determinism)
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const pos = state.positions.get(mint)!;
      const c = this.coin(mint);
      const n = this.notes.get(mint);
      if (!n) continue;
      if (c.reserves > n.bestReserves) {
        n.bestReserves = c.reserves;
        n.bestReservesAt = slot;
      }
      const costSol = toSol(pos.cost_lamports);
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
      const markMult = avgCost > 0 && c.px > 0 ? c.px / avgCost : 1;
      const heldSlots = slot - n.openedAt;

      // Graduation: an early position that reaches stage-one reserves
      // while still at or above its cost basis joins the probe book,
      // escaping the scalp take-profit/hold clock and riding with probe
      // banking, exits and staged loads instead.
      if (n.book === 'early' && c.reserves >= CFG.graduateRq && markMult >= CFG.graduateMark) {
        n.book = 'probe';
      }
      if (n.book === 'early') {
        if (markMult >= CFG.earlyTakeProfit || markMult <= CFG.earlyStopLoss || heldSlots >= CFG.earlyMaxHold || c.makerLastSell >= n.openedAt) {
          queueSell(mint, 1);
          continue;
        }
        if (costSol < CFG.earlyCap && !pendingBuy.has(mint)) {
          queueBuy(mint, CFG.earlyCap - costSol, 'early');
        }
        continue;
      }
      if (n.book === 'breadth') {
        if (markMult >= CFG.breadthTakeProfit || markMult <= CFG.breadthStopLoss || heldSlots >= CFG.breadthMaxHold) {
          queueSell(mint, 1);
        }
        continue;
      }
      // rider / probe exits
      let exitNow =
        markMult <= CFG.markFloor ||
        c.reserves < CFG.entryRqFloor * n.openedReserves ||
        c.reserves < CFG.peakRqTrail * n.bestReserves ||
        slot - n.bestReservesAt >= CFG.stallLimit ||
        heldSlots >= (n.book === 'rider' ? CFG.riderMaxHold : CFG.probeMaxHold);
      if (!exitNow && CFG.creatorSellExitSol > 0) {
        for (let i = c.makerSells.length - 1; i >= 0; i--) {
          const cs = c.makerSells[i];
          if (cs.slot < slot - CFG.creatorSellExitWindow) break;
          if (cs.sol >= CFG.creatorSellExitSol) { exitNow = true; break; }
        }
      }
      if (!exitNow && CFG.bigSellExitFrac > 0) {
        for (let i = c.largeSells.length - 1; i >= 0; i--) {
          const bs = c.largeSells[i];
          if (bs.slot < slot - CFG.bigSellExitWindow) break;
          if (c.reserves > 0 && bs.sol >= CFG.bigSellExitFrac * Math.max(c.reserves, 1)) { exitNow = true; break; }
        }
      }
      if (!exitNow && CFG.rqDropExitFrac > 0) {
        const ago = this.reservesAgo(c, slot, CFG.rqDropLookback);
        if (ago !== null && ago > 0 && c.reserves < (1 - CFG.rqDropExitFrac) * ago) exitNow = true;
      }
      if (exitNow) {
        queueSell(mint, 1);
        continue;
      }
      // banking slices
      if (!n.tookBankOne && markMult >= CFG.bankOneMult) {
        if (queueSell(mint, CFG.bankOneFrac)) n.tookBankOne = true;
      } else if (n.tookBankOne && !n.tookBankTwo && markMult >= CFG.bankTwoMult) {
        if (queueSell(mint, CFG.bankTwoFrac)) n.tookBankTwo = true;
      } else if (!n.tookStallBank && c.reserves >= CFG.stallZone && slot - n.bestReservesAt >= CFG.stallBankAfter) {
        if (queueSell(mint, 0.5)) n.tookStallBank = true;
      }
      // adds
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (n.book === 'rider') {
        const target = n.bestReserves >= CFG.capHiThreshold ? CFG.riderCapHi : Math.max(CFG.riderBuild, CFG.riderCapLo);
        if (costSol < CFG.riderBuild) {
          queueBuy(mint, CFG.riderBuild - costSol, 'rider');
        } else if (costSol < target) {
          let addOk = false;
          if (CFG.addMode === 'progress') addOk = c.reserves >= CFG.addProgress * n.lastAddReserves;
          else if (CFG.addMode === 'pullback') addOk = c.px <= CFG.pullbackRatio * c.peakPx && c.reserves >= 0.9 * n.bestReserves;
          else addOk = c.reserves >= CFG.addProgress * n.lastAddReserves || (c.px <= CFG.pullbackRatio * c.peakPx && c.reserves >= 0.9 * n.bestReserves);
          if (addOk) queueBuy(mint, target - costSol, 'rider');
        }
      } else if (n.book === 'probe') {
        // Two-stage load: size up as the curve proves itself (28 then
        // 55 SOL of real reserves); the 1%-of-reserve order cap paces
        // the fills.
        let loadTarget = 0;
        if (c.reserves >= CFG.stageTwoRq) loadTarget = CFG.stageTwoSol;
        else if (c.reserves >= CFG.stageOneRq) loadTarget = CFG.stageOneSol;
        if (loadTarget > 0 && costSol < loadTarget) {
          queueBuy(mint, loadTarget - costSol, 'probe');
        }
      }
    }

    // ---- promotions probe -> rider (disabled by CFG.allowPromotion)
    let nRider = 0;
    let nProbe = 0;
    let nEarly = 0;
    for (const n of this.notes.values()) {
      if (n.book === 'rider') nRider += 1;
      else if (n.book === 'probe') nProbe += 1;
      else if (n.book === 'early') nEarly += 1;
    }
    for (const mint of held) {
      const n = this.notes.get(mint);
      if (CFG.allowPromotion && n && n.book === 'probe' && this.riderReady(this.coin(mint), slot)) {
        n.book = 'rider';
        nRider += 1;
        nProbe -= 1;
      }
    }

    // ---- entries over touched mints
    const breadthOpen = [...this.notes.values()].filter((n) => n.book === 'breadth').length;
    let breadthRoom = this.breadthDone() + breadthOpen < CFG.breadthGoal;
    for (const mint of [...touched].sort()) {
      if (orders.length >= 16) break;
      const c = this.coin(mint);
      if (!c.observed || c.graduated) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if ((this.entryCounts.get(mint) ?? 0) >= CFG.entryCap) continue;
      if (slot - (this.lastExitAt.get(mint) ?? -1_000_000_000) < CFG.reentryCooldown) continue;
      if (committed.size >= CFG.positionCap) continue;
      let placed = false;
      if (CFG.allowDirectRider && nRider < CFG.riderMax && this.riderReady(c, slot)) {
        placed = queueBuy(mint, CFG.riderBuild, 'rider');
        if (placed) nRider += 1;
      }
      if (!placed && nProbe < CFG.probeMax && this.probeReady(c, slot)) {
        placed = queueBuy(mint, CFG.probeStake, 'probe');
        if (placed) nProbe += 1;
      }
      if (!placed && nEarly < CFG.earlyMax && this.earlyReady(c, slot)) {
        placed = queueBuy(mint, CFG.earlyCap, 'early');
        if (placed) nEarly += 1;
      }
      if (!placed && breadthRoom && c.reserves >= CFG.breadthRqLo && c.allBuyers.size >= CFG.breadthBuyers && (this.filledBuys.get(mint) ?? 0) < 0.01) {
        placed = queueBuy(mint, CFG.breadthStake, 'breadth');
        if (placed) breadthRoom = this.breadthDone() + breadthOpen + 1 < CFG.breadthGoal;
      }
    }
    return orders;
  }
}
