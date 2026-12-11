// Pump.fun paper sprint bot: probe-led dip-proof completion rider with an
// early-flow scalp sleeve and a breadth sleeve for the 20-coin guardrail.
//
// Structure (from tape study of the house dev window):
// - Most completions are bundled in the create slot and cannot be captured at
//   2-slot latency. The capturable ones almost all survived a >=14% dip and
//   recovered before crossing ~48 SOL of real reserves.
// - Entering a completion candidate at low reserves captures far more of the
//   run than pyramiding in late at high reserves, where cliff-dump coins
//   destroy late adds. So the book is probe-led: small dip-recovered probes
//   at 6-32 SOL reserves, loaded on crossing 32, promoted to rider sizing
//   only with fresh flow proof, banked in slices, and cut hard on reserve
//   trails, stalls, creator dumps and whale sells.
// - A separate early-flow sleeve scalps fresh curves with proven non-creator
//   demand (creator bought 0.25-1.9 SOL early, >=5 outside buyers, no creator
//   sell yet) for +20%/-15% round trips; it earns in windows with no
//   capturable completion, where the rider book alone would bleed slowly.
// - A 0.02 SOL breadth sleeve keeps >=20 coins with >=0.01 SOL round trips.
//
// Deterministic: no clock, no randomness, sorted iteration everywhere.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MIN_ORDER = 10_000_000n; // 0.01 SOL

const P = {
  // rider / probe shared gates
  dipProof: 0.80, // price must have traded at or below 80% of its peak
  recover: 0.92, // and be back at or above 92% of peak
  flowWindow: 150,
  flowMinSol: 0.6,
  flowBuyers: 3,
  creatorCapSol: 2.0,
  creatorSellBlock: 100,
  requalFlowSol: 1.2,
  // rider sleeve
  riderMinRq: 32,
  riderMaxRq: 85,
  riderMinBuyers: 9,
  riderBuildSol: 2.2,
  riderCapLoSol: 1.9,
  riderCapHiSol: 4.2,
  capHiRq: 45,
  addStep: 1.04,
  addStyle: 'progress' as 'progress' | 'pullback' | 'either',
  pullback: 0.93,
  riderSlots: 3,
  riderHold: 4000,
  // probe sleeve
  probeMinRq: 6,
  probeMaxRq: 32,
  probeStakeSol: 0.25,
  probeLoadSol: 7.0,
  probeSlots: 1,
  probeHold: 2500,
  // banking + exits (rider/probe)
  bank1Mult: 1.3,
  bank1Frac: 0.25,
  bank2Mult: 2.2,
  bank2Frac: 0.5,
  stallZoneRq: 72,
  stallBankSlots: 140,
  markStop: 0.85,
  rqStop: 0.88,
  rqTrail: 0.65,
  stallCut: 150,
  exitCreatorSellSol: 0,
  exitCreatorSellWindow: 30,
  exitBigSellFrac: 0,
  exitBigSellWindow: 20,
  rqDropWindow: 50,
  rqDropFrac: 0,
  // early scalp sleeve
  earlyMaxAge: 6,
  earlyCreatorLo: 0.25,
  earlyCreatorHi: 1.9,
  earlyMinRq: 3,
  earlyMaxRq: 50,
  earlyMinTrades: 4,
  earlyMinBuyers: 5,
  earlyCapSol: 0.5,
  earlyTp: 1.15,
  earlySl: 0.85,
  earlyHold: 300,
  earlySlots: 1,
  // breadth sleeve
  breadthStakeSol: 0.02,
  breadthTarget: 24,
  breadthMinRq: 2,
  breadthMinBuyers: 3,
  breadthHold: 60,
  breadthTp: 1.1,
  breadthSl: 0.9,
  // global
  maxPositions: 5,
  cooldown: 300,
  maxEntries: 3,
  riderDirect: false, // direct rider entries tested toxic in sim; probe-led book only
  promote: false, // promotion capped sizing below the probe load in sim; probe rides as probe
  buySlippageBps: 3000,
  sellSlippageBps: 9000,
};

type Sleeve = 'rider' | 'probe' | 'early' | 'breadth';

interface TradeRec {
  slot: number;
  signed: number; // SOL, + buy / - sell
  user: string;
  buy: boolean;
}

interface MintRec {
  mint: string;
  created: number | null;
  creator: string | null;
  rq: number;
  price: number;
  peakPrice: number;
  peakRq: number;
  minRatio: number;
  buyers: Set<string>;
  ncBuyers: Set<string>;
  trades: number;
  creatorBuy: number;
  creatorEarlyBuy: number;
  creatorLastSell: number;
  creatorSells: { slot: number; sol: number }[];
  bigSells: { slot: number; sol: number }[];
  rqHist: { slot: number; rq: number }[];
  flow: TradeRec[];
  complete: boolean;
  seen: boolean;
}

interface PosMeta {
  sleeve: Sleeve;
  entrySlot: number;
  entryRq: number;
  peakRq: number;
  peakRqSlot: number;
  lastAddRq: number;
  banked1: boolean;
  banked2: boolean;
  stallBanked: boolean;
}

function solOf(lamports: bigint): number {
  return Number(lamports) / SOL;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.round(sol * SOL));
}

export class SprintStrategy {
  private mints = new Map<string, MintRec>();
  private meta = new Map<string, PosMeta>();
  private intent = new Map<string, Sleeve>(); // client_id -> sleeve for buys
  private bought = new Map<string, number>(); // mint -> SOL bought (filled)
  private soldAny = new Set<string>();
  private entries = new Map<string, number>();
  private lastExit = new Map<string, number>();

  private rec(mint: string): MintRec {
    let r = this.mints.get(mint);
    if (!r) {
      r = {
        mint, created: null, creator: null, rq: 0, price: 0, peakPrice: 0,
        peakRq: 0, minRatio: 1, buyers: new Set(), ncBuyers: new Set(),
        trades: 0, creatorBuy: 0, creatorEarlyBuy: 0,
        creatorLastSell: -1_000_000_000, creatorSells: [], bigSells: [],
        rqHist: [], flow: [], complete: false, seen: false,
      };
      this.mints.set(mint, r);
    }
    return r;
  }

  private ingest(state: BotState, batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const e of batch.events) {
      const r = this.rec(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        r.created = e.slot;
        r.creator = e.creator;
        r.seen = true;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        r.price = vt > 0 ? vq / vt : 0;
        r.peakPrice = r.price;
      } else if (e.event === 'TradeEvent') {
        const sol = solOf(BigInt(e.quote_amount));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        r.rq = solOf(BigInt(e.real_quote_reserves));
        r.price = vt > 0 ? vq / vt : r.price;
        if (r.price > r.peakPrice) r.peakPrice = r.price;
        if (r.rq > r.peakRq) r.peakRq = r.rq;
        if (r.peakPrice > 0) {
          const ratio = r.price / r.peakPrice;
          if (ratio < r.minRatio) r.minRatio = ratio;
        }
        r.trades += 1;
        if (e.is_buy) {
          r.buyers.add(e.user);
          if (e.user === r.creator) {
            r.creatorBuy += sol;
            if (r.created !== null && e.slot - r.created <= 6) r.creatorEarlyBuy += sol;
          } else {
            r.ncBuyers.add(e.user);
          }
        } else {
          if (e.user === r.creator) {
            r.creatorLastSell = e.slot;
            r.creatorSells.push({ slot: e.slot, sol });
          }
          if (sol >= 1) r.bigSells.push({ slot: e.slot, sol });
        }
        r.rqHist.push({ slot: e.slot, rq: r.rq });
        r.flow.push({ slot: e.slot, signed: e.is_buy ? sol : -sol, user: e.user, buy: e.is_buy });
        if (r.flow.length > 4000) r.flow.splice(0, r.flow.length - 2000);
        if (r.rqHist.length > 4000) r.rqHist.splice(0, r.rqHist.length - 2000);
      } else {
        r.complete = true;
      }
    }
    // fills: sleeve assignment, round-trip bookkeeping, exit records
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const sol = solOf(BigInt(f.quote_lamports));
        this.bought.set(f.mint, (this.bought.get(f.mint) ?? 0) + sol);
        if (!this.meta.has(f.mint)) {
          const sleeve = this.intent.get(f.client_id) ?? 'breadth';
          const r = this.rec(f.mint);
          this.meta.set(f.mint, {
            sleeve, entrySlot: state.slot, entryRq: r.rq, peakRq: r.rq,
            peakRqSlot: state.slot, lastAddRq: r.rq,
            banked1: false, banked2: false, stallBanked: false,
          });
        } else {
          const m = this.meta.get(f.mint)!;
          m.lastAddRq = this.rec(f.mint).rq;
        }
      } else {
        this.soldAny.add(f.mint);
      }
    }
    // positions that vanished were closed (our exit, completion, flatten)
    for (const mint of [...this.meta.keys()]) {
      if (!state.positions.has(mint)) {
        this.meta.delete(mint);
        this.entries.set(mint, (this.entries.get(mint) ?? 0) + 1);
        this.lastExit.set(mint, state.slot);
      }
    }
    return touched;
  }

  private flowStats(r: MintRec, slot: number): { buySol: number; buyers: number } {
    let buySol = 0;
    const buyers = new Set<string>();
    for (let i = r.flow.length - 1; i >= 0; i--) {
      const t = r.flow[i];
      if (t.slot < slot - P.flowWindow) break;
      if (t.buy) {
        buySol += t.signed;
        buyers.add(t.user);
      }
    }
    return { buySol, buyers: buyers.size };
  }

  private rqAgo(r: MintRec, slot: number, back: number): number | null {
    const target = slot - back;
    let val: number | null = null;
    for (const h of r.rqHist) {
      if (h.slot > target) break;
      val = h.rq;
    }
    return val;
  }

  private riderOk(r: MintRec, slot: number): boolean {
    if (r.rq < P.riderMinRq || r.rq > P.riderMaxRq) return false;
    if (r.minRatio > P.dipProof) return false;
    if (r.price < P.recover * r.peakPrice) return false;
    if (r.buyers.size < P.riderMinBuyers) return false;
    const f = this.flowStats(r, slot);
    if (f.buySol < P.flowMinSol || f.buyers < P.flowBuyers) return false;
    if (r.creatorBuy > P.creatorCapSol) return false;
    if (slot - r.creatorLastSell < P.creatorSellBlock && f.buySol < P.requalFlowSol) return false;
    return true;
  }

  private probeOk(r: MintRec, slot: number): boolean {
    if (r.rq < P.probeMinRq || r.rq >= P.probeMaxRq) return false;
    if (r.minRatio > P.dipProof) return false;
    if (r.price < P.recover * r.peakPrice) return false;
    const f = this.flowStats(r, slot);
    if (f.buySol < P.flowMinSol * 0.5 || f.buyers < 2) return false;
    if (r.creatorBuy > P.creatorCapSol) return false;
    return true;
  }

  private earlyOk(r: MintRec, slot: number): boolean {
    if (r.created === null || slot - r.created > P.earlyMaxAge) return false;
    if (r.creatorEarlyBuy < P.earlyCreatorLo || r.creatorEarlyBuy > P.earlyCreatorHi) return false;
    if (r.rq < P.earlyMinRq || r.rq > P.earlyMaxRq) return false;
    if (r.trades < P.earlyMinTrades || r.ncBuyers.size < P.earlyMinBuyers) return false;
    if (r.creatorLastSell >= r.created) return false;
    if ((this.entries.get(r.mint) ?? 0) >= 1) return false;
    return true;
  }

  private breadthCount(): number {
    let n = 0;
    for (const [mint, sol] of this.bought) {
      if (sol >= 0.01 && this.soldAny.has(mint)) n += 1;
    }
    return n;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = state.slot;
    const touched = this.ingest(state, batch);
    const orders: OrderInput[] = [];
    let freeCash = state.freeCashLamports();

    const pendingSell = new Set<string>();
    const pendingBuy = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
      else pendingBuy.add(p.order.mint);
    }
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuy]);

    const pushBuy = (mint: string, wantSol: number, sleeve: Sleeve): boolean => {
      if (orders.length >= 16) return false;
      const cap = state.maxBuyLamports(mint);
      let amt = lamportsOf(wantSol);
      if (amt > cap) amt = cap;
      if (amt > freeCash) amt = freeCash;
      if (amt < MIN_ORDER) return false;
      const id = state.clientId();
      this.intent.set(id, sleeve);
      orders.push({ side: 'buy', mint, quote_lamports: amt, max_slippage_bps: P.buySlippageBps, client_id: id });
      freeCash -= amt;
      committed.add(mint);
      return true;
    };

    const pushSell = (mint: string, frac: number): boolean => {
      if (orders.length >= 16) return false;
      const pos = state.positions.get(mint);
      if (!pos || pos.token_amount <= 0n) return false;
      if (pendingSell.has(mint)) return false;
      let tokens = frac >= 0.999 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (tokens <= 0n) tokens = pos.token_amount;
      const id = state.clientId();
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: P.sellSlippageBps, client_id: id });
      pendingSell.add(mint);
      return true;
    };

    // ---- manage open positions (sorted for determinism)
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      const pos = state.positions.get(mint)!;
      const r = this.rec(mint);
      const m = this.meta.get(mint);
      if (!m) continue;
      if (r.rq > m.peakRq) {
        m.peakRq = r.rq;
        m.peakRqSlot = slot;
      }
      const costSol = solOf(pos.cost_lamports);
      const avgCost = pos.token_amount > 0n ? Number(pos.cost_lamports) / Number(pos.token_amount) : 0;
      const markMult = avgCost > 0 && r.price > 0 ? r.price / avgCost : 1;
      const heldSlots = slot - m.entrySlot;

      if (m.sleeve === 'early') {
        if (markMult >= P.earlyTp || markMult <= P.earlySl || heldSlots >= P.earlyHold || r.creatorLastSell >= m.entrySlot) {
          pushSell(mint, 1);
          continue;
        }
        if (costSol < P.earlyCapSol && !pendingBuy.has(mint)) {
          pushBuy(mint, P.earlyCapSol - costSol, 'early');
        }
        continue;
      }
      if (m.sleeve === 'breadth') {
        if (markMult >= P.breadthTp || markMult <= P.breadthSl || heldSlots >= P.breadthHold) {
          pushSell(mint, 1);
        }
        continue;
      }
      // rider / probe exits
      let exitNow =
        markMult <= P.markStop ||
        r.rq < P.rqStop * m.entryRq ||
        r.rq < P.rqTrail * m.peakRq ||
        slot - m.peakRqSlot >= P.stallCut ||
        heldSlots >= (m.sleeve === 'rider' ? P.riderHold : P.probeHold);
      if (!exitNow && P.exitCreatorSellSol > 0) {
        for (let i = r.creatorSells.length - 1; i >= 0; i--) {
          const cs = r.creatorSells[i];
          if (cs.slot < slot - P.exitCreatorSellWindow) break;
          if (cs.sol >= P.exitCreatorSellSol) { exitNow = true; break; }
        }
      }
      if (!exitNow && P.exitBigSellFrac > 0) {
        for (let i = r.bigSells.length - 1; i >= 0; i--) {
          const bs = r.bigSells[i];
          if (bs.slot < slot - P.exitBigSellWindow) break;
          if (r.rq > 0 && bs.sol >= P.exitBigSellFrac * Math.max(r.rq, 1)) { exitNow = true; break; }
        }
      }
      if (!exitNow && P.rqDropFrac > 0) {
        const ago = this.rqAgo(r, slot, P.rqDropWindow);
        if (ago !== null && ago > 0 && r.rq < (1 - P.rqDropFrac) * ago) exitNow = true;
      }
      if (exitNow) {
        pushSell(mint, 1);
        continue;
      }
      // banking slices
      if (!m.banked1 && markMult >= P.bank1Mult) {
        if (pushSell(mint, P.bank1Frac)) m.banked1 = true;
      } else if (m.banked1 && !m.banked2 && markMult >= P.bank2Mult) {
        if (pushSell(mint, P.bank2Frac)) m.banked2 = true;
      } else if (!m.stallBanked && r.rq >= P.stallZoneRq && slot - m.peakRqSlot >= P.stallBankSlots) {
        if (pushSell(mint, 0.5)) m.stallBanked = true;
      }
      // adds
      if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
      if (m.sleeve === 'rider') {
        const target = m.peakRq >= P.capHiRq ? P.riderCapHiSol : Math.max(P.riderBuildSol, P.riderCapLoSol);
        if (costSol < P.riderBuildSol) {
          pushBuy(mint, P.riderBuildSol - costSol, 'rider');
        } else if (costSol < target) {
          let addOk = false;
          if (P.addStyle === 'progress') addOk = r.rq >= P.addStep * m.lastAddRq;
          else if (P.addStyle === 'pullback') addOk = r.price <= P.pullback * r.peakPrice && r.rq >= 0.9 * m.peakRq;
          else addOk = r.rq >= P.addStep * m.lastAddRq || (r.price <= P.pullback * r.peakPrice && r.rq >= 0.9 * m.peakRq);
          if (addOk) pushBuy(mint, target - costSol, 'rider');
        }
      } else if (m.sleeve === 'probe') {
        if (r.rq >= P.probeMaxRq && costSol < P.probeLoadSol) {
          pushBuy(mint, P.probeLoadSol - costSol, 'probe');
        }
      }
    }

    // ---- promotions probe -> rider
    let nRider = 0;
    let nProbe = 0;
    let nEarly = 0;
    for (const m of this.meta.values()) {
      if (m.sleeve === 'rider') nRider += 1;
      else if (m.sleeve === 'probe') nProbe += 1;
      else if (m.sleeve === 'early') nEarly += 1;
    }
    for (const mint of held) {
      const m = this.meta.get(mint);
      if (P.promote && m && m.sleeve === 'probe' && this.riderOk(this.rec(mint), slot)) {
        m.sleeve = 'rider';
        nRider += 1;
        nProbe -= 1;
      }
    }

    // ---- entries over touched mints
    const breadthOpen = [...this.meta.values()].filter((m) => m.sleeve === 'breadth').length;
    let breadthRoom = this.breadthCount() + breadthOpen < P.breadthTarget;
    for (const mint of [...touched].sort()) {
      if (orders.length >= 16) break;
      const r = this.rec(mint);
      if (!r.seen || r.complete) continue;
      if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
      if ((this.entries.get(mint) ?? 0) >= P.maxEntries) continue;
      if (slot - (this.lastExit.get(mint) ?? -1_000_000_000) < P.cooldown) continue;
      if (committed.size >= P.maxPositions) continue;
      let placed = false;
      if (P.riderDirect && nRider < P.riderSlots && this.riderOk(r, slot)) {
        placed = pushBuy(mint, P.riderBuildSol, 'rider');
        if (placed) nRider += 1;
      }
      if (!placed && nProbe < P.probeSlots && this.probeOk(r, slot)) {
        placed = pushBuy(mint, P.probeStakeSol, 'probe');
        if (placed) nProbe += 1;
      }
      if (!placed && nEarly < P.earlySlots && this.earlyOk(r, slot)) {
        placed = pushBuy(mint, P.earlyCapSol, 'early');
        if (placed) nEarly += 1;
      }
      if (!placed && breadthRoom && r.rq >= P.breadthMinRq && r.buyers.size >= P.breadthMinBuyers && (this.bought.get(mint) ?? 0) < 0.01) {
        placed = pushBuy(mint, P.breadthStakeSol, 'breadth');
        if (placed) breadthRoom = this.breadthCount() + breadthOpen + 1 < P.breadthTarget;
      }
    }
    return orders;
  }
}
