// Crowd-surge ledger strategy for pump.fun bonding-curve replay.
//
// The core idea is breadth before size. A fresh coin only earns capital once
// its tape shows a crowd rather than a single actor: many distinct buyers,
// real net SOL inflow, and enough two-way flow (sellers present too) that the
// price is being discovered instead of painted. Strong tapes get a bigger
// first stake and room to pyramid; marginal tapes get a small, short leash.
// Coins already marching toward graduation get a separate, looser door,
// because near completion the remaining curve travel is the prize.
//
// Everything is decided from the event tape and the account snapshot the
// harness hands us. No wall clock, no randomness: event timestamps drive all
// ages and windows, so two runs over the same tape agree exactly.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface StrategyParams {
  addGrowth: number; addMinRatio: number; ddFlattenAt: number;
  ddShrinkAt: number; ddStopAt: number; initFrac: number; lateFrac: number;
  maxPriceUp: number; minBuyers: number; minNetSol: number;
  minSellRatio: number; paceSecs: number; stakeFrac: number;
  stopLoss: number; strongSr: number; tp1At: number; tp1Frac: number;
  weakMaxHold: number; weakStop: number; window: number;
}

// Parameter notes (dev-tape distributions, not curve-fitting to single
// coins; each sits on a plateau of neighbouring values):
// - maxPriceUp 1.1: priceUp is measured from the create price, and a
//   25-buyer crowd with >=3 SOL net has usually already moved the curve
//   +50-110% by the time breadth confirms (median +86% at the moment the
//   25th distinct buyer lands). Capping at +80% rejects the median
//   confirmed crowd and keeps only the slower half.
// - stakeFrac 0.52: with five slots and adds clipped to 1% of reserve
//   per batch, a 65%-of-equity target lets the first two names absorb
//   all cash and self-impact; about half of equity still concentrates,
//   but leaves room for a third name to deploy while the first two work.
// - weakStop 0.19: adds blend the entry price upward while deployment is
//   still ramping, so a -13% stop fires on ordinary churn before the
//   position is even built. The weak tier's real leash is weakMaxHold;
//   its price stop belongs near the strong stop (0.22).
export const DEFAULT_PARAMS: StrategyParams = {
  addGrowth: 1.25, addMinRatio: -0.05, ddFlattenAt: 0.3, ddShrinkAt: 0.18,
  ddStopAt: 0.22, initFrac: 0.09, lateFrac: 0.95, maxPriceUp: 1.1,
  minBuyers: 22, minNetSol: 3, minSellRatio: 0.3, paceSecs: 21600,
  stakeFrac: 0.52, stopLoss: 0.22, strongSr: 0.55, tp1At: 0.7,
  tp1Frac: 0.5, weakMaxHold: 250, weakStop: 0.19, window: 110,
};

// ---------------------------------------------------------------- constants

const LAMPORTS = 1_000_000_000;
const GRADUATION_SOL = 85; // real reserve where a pump curve completes
const MIN_REAL_SOL = 2.5; // below this the curve is too thin to trust an exit
// One wallet over this share of gross buys is a puppeteer, not a crowd.
const MAX_WALLET_SHARE = 0.45;
const MAX_NAMES = 6; // ceiling on simultaneous names, whatever the cap allows
// No add count or cooldown cap: the harness clips every buy to 1% of the
// coin's real reserve per batch, so reaching the stakeFrac allocation
// necessarily takes dozens of batches. The pending-order check already
// paces adds to one per fill latency; any extra cooldown or count cap
// strands the position at the clipped first slice (~0.05 SOL) and the
// allocation target is never reached.
const ADD_COOLDOWN_SECS = 0;
const FLOW_SECS = 30; // recent-flow lookback for fade / continuation checks
const WHALE_SELL_SOL = 4; // a single sell this large is a whale leaving
const MIN_ORDER_SOL = 0.02; // never send dust; fees would eat it
// Wide buy slippage: fills land 2 slots after the decision on a tape
// moving several percent per slot, and the size cap (1% of reserve) is
// the real risk control. An 8% band mostly rejects adds into strength —
// exactly the fills deployment needs — without protecting the entry.
const BUY_SLIPPAGE_BPS = 2000;
const SELL_SLIPPAGE_BPS = 1500;
const MAX_LEDGERS = 4000; // bound memory on a long tape

// ------------------------------------------------------------------- types

type Tier = 'strong' | 'weak' | 'completer' | 'probe';

interface FlowTick {
  ts: number;
  /** Signed SOL: positive for a buy, negative for a sell. */
  sol: number;
}

interface CoinLedger {
  mint: string; bornTs: number; lastTs: number;
  /** First price we ever saw, the anchor for "already ran" checks. */
  firstPrice: number; lastPrice: number; buyers: Set<string>;
  buyCount: number; sellCount: number; buySol: number; sellSol: number;
  /** Gross buy SOL per wallet, for dominance checks. */
  walletBuy: Map<string, number>; biggestBuy: number; flow: FlowTick[];
  lastWhaleSellTs: number; complete: boolean;
}

interface PositionMeta {
  tier: Tier; openedTs: number;
  /** Volume-weighted entry price, refreshed from fills. */
  entryPrice: number; peakPrice: number;
  /** SOL committed so far across the first buy and any adds. */
  stakedSol: number; adds: number; lastAddTs: number; banked: boolean;
  /** Set once we have asked to leave, so we do not ask twice. */
  exiting: boolean;
}

interface Candidate { mint: string; tier: Tier; score: number; ledger: CoinLedger; }

// ----------------------------------------------------------------- helpers

function solOf(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function lamportsOf(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * LAMPORTS)));
}

/** Spot price in SOL per token from virtual reserves; 0 when unknown. */
function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  return vq / vt;
}

/**
 * Rough SOL a full exit would realise right now. Selling into the curve
 * walks the price down, so this uses the constant-product payout rather
 * than spot times size, which would flatter every position.
 */
function exitValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const t = Number(tokens);
  if (vt <= 0 || vq <= 0 || t <= 0) return 0;
  return (vq * t) / (vt + t) / LAMPORTS;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

// ---------------------------------------------------------------- strategy

export function createStrategy(params: StrategyParams = DEFAULT_PARAMS): Bot {
  const p = params;
  const ledgers = new Map<string, CoinLedger>();
  const metas = new Map<string, PositionMeta>();
  /** Mints that already cost us money once; never touch them again. */
  const banned = new Set<string>();
  /** Running realised result per mint, to spot a losing close. */
  const realised = new Map<string, number>();

  let startTs: number | null = null;
  let nowTs = 0;
  let lastSlot = -1;
  let peakEquity = 0;
  let flattened = false;

  // ------------------------------------------------------------ ledger IO

  function ledgerFor(mint: string, ts: number): CoinLedger {
    let led = ledgers.get(mint);
    if (!led) {
      led = {
        mint, bornTs: ts, lastTs: ts, firstPrice: 0,
        lastPrice: 0, buyers: new Set(), buyCount: 0, sellCount: 0,
        buySol: 0, sellSol: 0, walletBuy: new Map(), biggestBuy: 0,
        flow: [], lastWhaleSellTs: -1, complete: false,
      };
      ledgers.set(mint, led);
    }
    return led;
  }

  function notePrice(led: CoinLedger, price: number): void {
    if (price <= 0) return;
    if (led.firstPrice <= 0) led.firstPrice = price;
    led.lastPrice = price;
  }

  function pruneFlow(led: CoinLedger): void {
    const cutoff = nowTs - Math.max(p.window, FLOW_SECS) - 5;
    let drop = 0;
    while (drop < led.flow.length && led.flow[drop].ts < cutoff) drop++;
    if (drop > 0) led.flow.splice(0, drop);
  }

  /** Signed SOL flow over the recent lookback, plus its gross size. */
  function recentFlow(led: CoinLedger): { net: number; gross: number } {
    let net = 0;
    let gross = 0;
    const cutoff = nowTs - FLOW_SECS;
    for (let i = led.flow.length - 1; i >= 0; i--) {
      const tick = led.flow[i];
      if (tick.ts < cutoff) break;
      net += tick.sol;
      gross += Math.abs(tick.sol);
    }
    return { net, gross };
  }

  function ingest(batch: Batch): void {
    // Event timestamps are the only clock. Slot cadence in this replay is
    // NOT ~0.4s (the dev tape spans 403,023 slots over 86,357 seconds of
    // event time, ~0.214s/slot), so advancing nowTs by slot deltas makes
    // the strategy clock run ~1.87x faster than event time: within about
    // two minutes every newborn coin measures older than the entry window
    // and every flow tick is pruned, so nothing ever trades. Batches with
    // no events simply do not advance time; prices have not moved either.
    lastSlot = batch.slot;

    for (const ev of batch.events) {
      const ts = Number(ev.timestamp);
      if (Number.isFinite(ts) && ts > 0) {
        if (startTs === null) startTs = ts;
        if (ts > nowTs) nowTs = ts;
      }
      const at = Number.isFinite(ts) && ts > 0 ? ts : nowTs;

      if (ev.event === 'CreateEvent') {
        const led = ledgerFor(ev.mint, at);
        led.bornTs = at;
        led.lastTs = at;
        const vt = Number(ev.virtual_token_reserves);
        const vq = Number(ev.virtual_quote_reserves);
        if (vt > 0 && vq > 0) notePrice(led, vq / vt);
      } else if (ev.event === 'TradeEvent') {
        const led = ledgerFor(ev.mint, at);
        led.lastTs = at;
        const sol = Number(BigInt(ev.quote_amount || ev.sol_amount)) / LAMPORTS;
        const vt = Number(ev.virtual_token_reserves);
        const vq = Number(ev.virtual_quote_reserves);
        if (vt > 0 && vq > 0) notePrice(led, vq / vt);
        if (ev.is_buy) {
          led.buyCount++;
          led.buySol += sol;
          led.buyers.add(ev.user);
          const prev = led.walletBuy.get(ev.user) ?? 0;
          led.walletBuy.set(ev.user, prev + sol);
          if (prev + sol > led.biggestBuy) led.biggestBuy = prev + sol;
          led.flow.push({ ts: at, sol });
        } else {
          led.sellCount++;
          led.sellSol += sol;
          led.flow.push({ ts: at, sol: -sol });
          if (sol >= WHALE_SELL_SOL) led.lastWhaleSellTs = at;
        }
        pruneFlow(led);
      } else {
        const led = ledgerFor(ev.mint, at);
        led.complete = true;
        led.lastTs = at;
      }
    }

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        // A refused first buy leaves no position: drop its meta so the
        // coin can be judged again. A refused sell must clear the exiting
        // flag, or the position becomes a zombie that never retries.
        const meta = metas.get(fill.mint);
        if (meta && fill.side === 'buy' && meta.stakedSol <= 0 &&
          !batch.account.positions.some((pos) => pos.mint === fill.mint)) {
          metas.delete(fill.mint);
        } else if (meta && fill.side === 'sell') {
          meta.exiting = false;
        }
        continue;
      }
      const quote = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
      const prior = realised.get(fill.mint) ?? 0;
      realised.set(fill.mint, fill.side === 'buy' ? prior - quote : prior + quote);
      const meta = metas.get(fill.mint);
      if (meta && fill.side === 'buy') {
        meta.stakedSol += quote;
        const tokens = Number(BigInt(fill.token_amount));
        if (tokens > 0) {
          // Blend the new fill into the entry anchor by SOL weight.
          const fillPrice = (quote * LAMPORTS) / tokens;
          const oldWeight = Math.max(0, meta.stakedSol - quote);
          meta.entryPrice =
            meta.entryPrice > 0 && oldWeight > 0
              ? (meta.entryPrice * oldWeight + fillPrice * quote) / meta.stakedSol
              : fillPrice;
          if (meta.peakPrice <= 0) meta.peakPrice = meta.entryPrice;
        }
      }
    }

    // A position that vanished from the account at a loss bans the mint.
    // Only metas that actually filled (stakedSol > 0) can vanish: a meta
    // whose first buy is still in flight (latency is 2 slots, and batches
    // arrive on consecutive slots) has no position yet by design, and
    // deleting it here orphans the position when the fill lands — no
    // exits, no adds, slot occupied until flatten.
    for (const mint of [...metas.keys()]) {
      const meta = metas.get(mint);
      if (meta && meta.stakedSol > 0 &&
        !batch.account.positions.some((pos) => pos.mint === mint)) {
        const net = realised.get(mint) ?? 0;
        if (net < -0.001) banned.add(mint);
        metas.delete(mint);
      }
    }

    // Keep the ledger map bounded: forget stale coins we neither hold nor ban.
    if (ledgers.size > MAX_LEDGERS) {
      for (const [mint, led] of ledgers) {
        if (ledgers.size <= MAX_LEDGERS) break;
        if (metas.has(mint) || banned.has(mint)) continue;
        if (nowTs - led.lastTs > p.window * 2) ledgers.delete(mint);
      }
    }
  }

  // ------------------------------------------------------------- account

  function equitySol(state: BotState): number {
    let total = solOf(state.cash);
    for (const [mint, holding] of state.positions) {
      total += exitValueSol(state, mint, holding.token_amount);
    }
    return total;
  }

  function drawdown(equity: number): number {
    if (peakEquity <= 0) return 0;
    return clamp01(1 - equity / peakEquity);
  }

  function pendingSide(state: BotState, mint: string, side: string): boolean {
    for (const pend of state.pending.values()) {
      if (pend.order.mint === mint && pend.order.side === side) return true;
    }
    return false;
  }

  // -------------------------------------------------------------- scoring

  interface TapeRead {
    buyers: number; netSol: number; sellRatio: number; dominance: number;
    priceUp: number; age: number; realSol: number; graduation: number;
  }

  function readTape(state: BotState, led: CoinLedger): TapeRead {
    const curve = state.curves.get(led.mint);
    const realSol = curve ? solOf(curve.real_quote_reserves) : 0;
    return {
      buyers: led.buyers.size,
      netSol: led.buySol - led.sellSol,
      sellRatio: led.buyCount > 0 ? led.sellCount / led.buyCount : 0,
      dominance: led.buySol > 0 ? led.biggestBuy / led.buySol : 1,
      priceUp: led.firstPrice > 0 && led.lastPrice > 0
        ? led.lastPrice / led.firstPrice - 1 : 0,
      age: Math.max(0, nowTs - led.bornTs),
      realSol,
      graduation: clamp01(realSol / GRADUATION_SOL),
    };
  }

  /**
   * Judge a coin we do not hold. Returns a candidate when the tape earns
   * capital, or null when any hard guardrail says no. The score only ranks
   * candidates against each other; the gates decide admission.
   */
  function judge(state: BotState, led: CoinLedger): Candidate | null {
    if (led.complete || banned.has(led.mint) || metas.has(led.mint)) return null;
    if (state.positions.has(led.mint)) return null;
    if (pendingSide(state, led.mint, 'buy')) return null;
    const t = readTape(state, led);

    // Hard guardrails, shared by every tier. Creator selling is NOT one:
    // on this tape the creator has already sold something on ~40% of
    // coins by the time a 25-buyer crowd confirms, winners included —
    // creators routinely trim the launch buy into a healthy tape, and
    // neither the fact nor the size of that sell separates winners from
    // losers once breadth, dominance and flow are gated. Blocking it
    // halves the candidate pool for no protection.
    if (t.realSol < MIN_REAL_SOL) return null;
    if (t.dominance > MAX_WALLET_SHARE) return null;
    if (nowTs - led.lastWhaleSellTs < 10) return null;
    const flow = recentFlow(led);
    if (flow.net < -0.5) return null; // crowd already heading for the door

    const broad = t.buyers >= p.minBuyers;
    const funded = t.netSol >= p.minNetSol;
    const twoWay = t.sellRatio >= p.minSellRatio;
    const notRun = t.priceUp <= p.maxPriceUp;
    const fresh = t.age <= p.window;

    let tier: Tier | null = null;
    if (broad && funded && twoWay && notRun && fresh) {
      tier = t.sellRatio >= p.strongSr ? 'strong' : 'weak';
    } else if (
      // Completer door: deep into the curve with inflow still arriving.
      // Breadth and freshness relax; dominance and fade do not.
      t.graduation >= 0.55 &&
      t.netSol >= p.minNetSol * 2 &&
      t.buyers >= Math.floor(p.minBuyers * 0.6) &&
      flow.net > 0 &&
      t.priceUp <= p.maxPriceUp * 2.5
    ) {
      tier = 'completer';
    } else if (
      // Borderline probe: almost broad, almost funded, still cheap. A
      // token-sized stake buys information without pretending conviction.
      fresh &&
      notRun &&
      t.buyers >= Math.floor(p.minBuyers * 0.75) &&
      t.netSol >= p.minNetSol * 0.7 &&
      t.sellRatio >= p.minSellRatio * 0.7 &&
      flow.net > 0
    ) {
      tier = 'probe';
    }
    if (tier === null) return null;

    const score =
      Math.min(t.buyers, 80) / 80 +
      Math.min(t.netSol, 15) / 15 +
      Math.min(t.sellRatio, 1) +
      t.graduation * 0.75 +
      (flow.gross > 0 ? clamp01(flow.net / flow.gross) * 0.5 : 0) -
      Math.max(0, t.priceUp) * 0.4 -
      t.dominance * 0.5;
    return { mint: led.mint, tier, score, ledger: led };
  }

  function stakeFor(tier: Tier, equity: number, dd: number): number {
    const base = equity * p.initFrac;
    const tierMult =
      tier === 'strong' ? 1.6 : tier === 'completer' ? 1.2
        : tier === 'weak' ? 0.55 : 0.25;
    const brake = dd >= p.ddShrinkAt ? 0.5 : 1;
    return base * tierMult * brake;
  }

  // ---------------------------------------------------------------- exits

  /**
   * Decide exits for everything held. Returns orders plus the mints being
   * fully closed, so the caller knows which slots free up this batch.
   */
  function planExits(state: BotState, dd: number):
    { orders: OrderInput[]; closing: Set<string> } {
    const orders: OrderInput[] = [];
    const closing = new Set<string>();

    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      const led = ledgers.get(mint);
      const price = priceOf(state, mint);
      if (!meta || price <= 0) continue;
      if (price > meta.peakPrice) meta.peakPrice = price;
      if (meta.exiting || pendingSide(state, mint, 'sell')) continue;

      const entry = meta.entryPrice > 0 ? meta.entryPrice : price;
      const pnl = price / entry - 1;
      const heldSecs = nowTs - meta.openedTs;
      const tape = led ? readTape(state, led) : null;
      const flow = led ? recentFlow(led) : { net: 0, gross: 0 };
      const nearGrad = tape !== null && tape.graduation >= 0.7;

      const sellAll = (why: string): void => {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS });
        meta.exiting = true;
        closing.add(mint);
        if (pnl < 0) banned.add(mint);
        void why;
      };

      // Account-level brake outranks every per-coin opinion.
      if (dd >= p.ddFlattenAt || flattened) {
        sellAll('drawdown flatten');
        continue;
      }
      // A whale bolting ends the thesis on the spot. Creator selling does
      // not: creators routinely sell part of the launch buy into a healthy
      // tape, and exiting on it (like exiting on a 30s flow fade, below)
      // cuts winners during ordinary two-way churn; the stop, time stop
      // and trail govern exits.
      if (led && nowTs - led.lastWhaleSellTs < 5 && pnl < 0.25) {
        sellAll('whale exit');
        continue;
      }
      // Stops: weak and probe names get the tight leash, the rest the wide.
      const stop = meta.tier === 'weak' || meta.tier === 'probe'
        ? p.weakStop : p.stopLoss;
      if (pnl <= -stop) {
        sellAll('stop loss');
        continue;
      }
      // Weak names are rentals: out by the clock whatever the tape says.
      if ((meta.tier === 'weak' || meta.tier === 'probe') &&
        heldSecs >= p.weakMaxHold) {
        sellAll('weak time stop');
        continue;
      }
      // No demand-fade exit: 30s net flow flips negative constantly on a
      // live two-way tape (sellRatio >= 0.3 is an entry requirement), so
      // fading flow is churn, not thesis death. The stop, weak time stop,
      // take-profit slice and trailing stop below are the exit discipline.
      // Bank the first slice into strength, once.
      if (!meta.banked && pnl >= p.tp1At) {
        const slice = (holding.token_amount *
          BigInt(Math.round(p.tp1Frac * 1000))) / 1000n;
        if (slice > 0n && slice < holding.token_amount) {
          orders.push({ side: 'sell', mint, token_amount: slice,
            max_slippage_bps: SELL_SLIPPAGE_BPS });
          meta.banked = true;
          continue;
        }
      }
      // Trailing stop on the remainder. The trail widens near graduation,
      // where the last stretch of curve is violent but valuable.
      if (meta.banked && meta.peakPrice > entry) {
        // After banking half at +70%, the remainder is house money but
        // pump tapes give back gains fast; an ~18% trail keeps most of
        // a run while still leaving room for ordinary churn. Near
        // graduation the last curve stretch is violent, so widen.
        const trail = nearGrad ? 0.3 : 0.18;
        if (price <= meta.peakPrice * (1 - trail)) {
          sellAll('trailing stop');
          continue;
        }
      }
      // Stale strong position: long held, going nowhere, crowd gone quiet.
      if (meta.tier !== 'weak' && heldSecs >= p.weakMaxHold * 4 &&
        Math.abs(pnl) < 0.1 && flow.net <= 0) {
        sellAll('stale position');
        continue;
      }
    }
    return { orders, closing };
  }

  // ----------------------------------------------------------------- adds

  function planAdds(state: BotState, equity: number, dd: number,
    budget: { freeSol: number }, closing: Set<string>): OrderInput[] {
    const orders: OrderInput[] = [];
    if (dd >= p.ddStopAt) return orders;

    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      const led = ledgers.get(mint);
      if (!meta || !led || closing.has(mint) || meta.exiting) continue;
      // Every tier pyramids: the tier set the first slice and the exit
      // leash, but deployment to the allocation cap is mechanical. Weak
      // and probe names that are working are exactly the ones whose
      // clipped first slice most needs topping up.
      if (meta.banked) continue;
      if (nowTs - meta.lastAddTs < ADD_COOLDOWN_SECS) continue;
      if (pendingSide(state, mint, 'buy')) continue;

      const price = priceOf(state, mint);
      if (price <= 0 || meta.entryPrice <= 0) continue;
      const pnl = price / meta.entryPrice - 1;
      // Only pyramid into health: not underwater, not already parabolic.
      // Creator selling does not block adds either (see judge): the flow
      // check below is the live read on whether demand is still arriving.
      if (pnl < -0.05 || pnl > p.tp1At) continue;

      // Inflow must still be arriving, allowing a small net-negative wobble.
      const flow = recentFlow(led);
      if (flow.gross <= 0) continue;
      if (flow.net / flow.gross < p.addMinRatio) continue;

      const costSol = solOf(holding.cost_lamports);
      // Ask for the whole remaining allocation every batch; the harness
      // clips each buy to 1% of real reserve, so the fill is the clip,
      // not the request. Sizing the add as a fraction (addGrowth) of the
      // clipped amount already staked asks for less than the clip — often
      // under the dust floor — and deployment stalls near zero.
      let addSol = equity * p.stakeFrac - costSol;
      // Respect the per-name allocation cap and the cash actually free.
      addSol = Math.min(addSol, budget.freeSol);
      addSol = Math.min(addSol, solOf(state.maxBuyLamports(mint)));
      if (dd >= p.ddShrinkAt) addSol *= 0.5;
      if (addSol < MIN_ORDER_SOL) continue;

      orders.push({ side: 'buy', mint, quote_lamports: lamportsOf(addSol),
        max_slippage_bps: BUY_SLIPPAGE_BPS });
      budget.freeSol -= addSol;
      meta.adds++;
      meta.lastAddTs = nowTs;
    }
    return orders;
  }

  // -------------------------------------------------------------- entries

  function planEntries(state: BotState, equity: number, dd: number,
    budget: { freeSol: number }, closing: Set<string>, room: number): OrderInput[] {
    const orders: OrderInput[] = [];
    if (dd >= p.ddStopAt || flattened) return orders;
    // No fresh names in the last slice of the pacing window: a position
    // opened there has no time to prove itself before the flatten.
    if (startTs !== null && nowTs - startTs >= p.paceSecs * p.lateFrac) {
      return orders;
    }

    const candidates: Candidate[] = [];
    for (const led of ledgers.values()) {
      const cand = judge(state, led);
      if (cand) candidates.push(cand);
    }
    candidates.sort((a, b) => b.score - a.score);

    let slots = room;
    for (const cand of candidates) {
      if (slots <= 0) break;
      let stake = stakeFor(cand.tier, equity, dd);
      stake = Math.min(stake, budget.freeSol);
      stake = Math.min(stake, solOf(state.maxBuyLamports(cand.mint)));
      stake = Math.min(stake, equity * p.stakeFrac);
      if (stake < MIN_ORDER_SOL) continue;

      orders.push({ side: 'buy', mint: cand.mint,
        quote_lamports: lamportsOf(stake), max_slippage_bps: BUY_SLIPPAGE_BPS });
      budget.freeSol -= stake;
      slots--;
      metas.set(cand.mint, {
        tier: cand.tier, openedTs: nowTs, entryPrice: cand.ledger.lastPrice,
        peakPrice: cand.ledger.lastPrice, stakedSol: 0, adds: 0,
        lastAddTs: nowTs, banked: false, exiting: false,
      });
      void closing;
    }
    return orders;
  }

  /**
   * Rotation: when the book is full and a clearly stronger candidate shows
   * up, evict the weakest holding (flat or losing, quiet tape) to fund it.
   * The eviction sells this batch; the entry waits for the slot to clear,
   * which keeps position-cap accounting honest.
   */
  function planRotation(state: BotState, dd: number,
    closing: Set<string>): OrderInput[] {
    if (dd >= p.ddStopAt || flattened) return [];
    if (startTs !== null && nowTs - startTs >= p.paceSecs * p.lateFrac) {
      return [];
    }
    let best: Candidate | null = null;
    for (const led of ledgers.values()) {
      const cand = judge(state, led);
      if (cand && (best === null || cand.score > best.score)) best = cand;
    }
    if (!best || best.tier === 'probe') return [];

    let weakestMint: string | null = null;
    let weakestScore = Infinity;
    for (const [mint, holding] of state.positions) {
      const meta = metas.get(mint);
      const led = ledgers.get(mint);
      if (!meta || !led || closing.has(mint) || meta.exiting) continue;
      if (pendingSide(state, mint, 'sell')) continue;
      const price = priceOf(state, mint);
      const pnl = price > 0 && meta.entryPrice > 0
        ? price / meta.entryPrice - 1 : 0;
      if (pnl > 0.15) continue; // never evict a working position
      const flow = recentFlow(led);
      const health =
        pnl * 2 + (flow.gross > 0 ? flow.net / flow.gross : 0) +
        (meta.tier === 'strong' ? 0.4 : 0);
      if (health < weakestScore) {
        weakestScore = health;
        weakestMint = mint;
        void holding;
      }
    }
    if (weakestMint === null) return [];
    // Demand a decisive gap, not a marginal preference, before churning.
    if (best.score - weakestScore < 1.1) return [];

    const holding = state.positions.get(weakestMint);
    const meta = metas.get(weakestMint);
    if (!holding || !meta) return [];
    meta.exiting = true;
    closing.add(weakestMint);
    const price = priceOf(state, weakestMint);
    if (price > 0 && meta.entryPrice > 0 && price < meta.entryPrice) {
      banned.add(weakestMint);
    }
    return [{ side: 'sell', mint: weakestMint,
      token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS }];
  }

  // ------------------------------------------------------------------ bot

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(batch);
      const equity = equitySol(state);
      if (equity > peakEquity) peakEquity = equity;
      const dd = drawdown(equity);
      if (dd >= p.ddFlattenAt) flattened = true;

      const cap = Math.min(state.hello.caps.max_open_positions, MAX_NAMES);
      const { orders: exitOrders, closing } = planExits(state, dd);
      const orders: OrderInput[] = [...exitOrders];

      // Positions being closed this batch still occupy their slot until the
      // sell fills, so they do not free room for an entry in the same reply;
      // counting them as free would earn a max_open_positions rejection and
      // orphan the new position's meta.
      const committed = state.committedPositionCount();
      const room = Math.max(0, cap - committed);
      const budget = { freeSol: Math.max(0, solOf(state.freeCashLamports())) };

      if (room <= 0 && closing.size === 0) {
        orders.push(...planRotation(state, dd, closing));
      } else {
        orders.push(...planAdds(state, equity, dd, budget, closing));
        orders.push(...planEntries(state, equity, dd, budget, closing, room));
      }

      const maxOrders = state.hello.caps.max_orders_per_batch;
      return orders.slice(0, Math.max(0, maxOrders));
    },
  };
}
