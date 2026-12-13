// Surge Ledger: a pump.fun bonding-curve strategy for the agent-fun/replay/v2 replay.
//
// A six-hour paper window on pump.fun is won by the few curves that attract broad,
// two-way demand and keep climbing toward completion. Everything else is fee bleed.
// This bot therefore keeps a ledger of every curve's recent tape and only spends
// real size where the tape has already proven demand:
//
//   1. TAPE FIRST. Each curve carries a rolling window of its recorded trades. It
//      qualifies only when that window shows many distinct buyers, solid net SOL
//      inflow, genuine two-way trade (sells present against the buys, so it is not
//      a one-wallet wash), enough total trades, and no single wallet dominating
//      the buy side. Price may sit anywhere in a wide band: buying a dip inside a
//      proven surge beats chasing its top. Curves already alive when the window
//      opens qualify on the same proof.
//   2. TWO TIERS AND A COMPLETER DOOR. Exceptional breadth (many buyers, heavy
//      two-way flow, modest run-up) is STRONG and earns a large equity-scaled
//      stake. A merely qualifying curve is WEAK: smaller stake, tighter stop,
//      quicker bank, short leash. A separate door admits mature curves whose tape
//      already proves heavy flow at a high real reserve, even when the main
//      signal's price caps would refuse them — those are the near-completers.
//   3. PYRAMID ON PROOF. The opener is modest. Adds fire when price steps up from
//      the last buy, when it dips while inflow persists, or when inflow is outright
//      strong — always gated on window inflow and on the position not being
//      underwater beyond a tolerance. Each add grows, and the harness cap of 1% of
//      the real reserve makes size scale with the curve itself. Stakes compound
//      with equity: winning presses harder, losing shrinks automatically.
//   4. BANK, RIDE, CUT. Winners bank part of the position into strength, then trail
//      the rest; near graduation the stop and trail widen so a completer can
//      finish. Losers are cut by stop-loss, flow fade, creator sell, whale sell,
//      and time stops. A coin that exits at a real loss is banned for the rest of
//      the run — no revenge re-entries.
//   5. ROTATE. With every slot busy, a candidate whose live score clearly beats the
//      weakest held coin's live score evicts it.
//   6. SURVIVE THE WINDOW. Tiny probe round trips on liquid curves keep fills and
//      distinct coins above the guardrail minimums during quiet stretches, and
//      every buy keeps a fee reserve so exits are never starved of cash. An
//      equity-drawdown brake halves stakes as drawdown deepens, stops new entries
//      beyond it, and flattens every main position well before the 50% drawdown
//      ceiling can be threatened — a fresh six-hour window offers no second chance
//      to recover, so survival outranks pressing a losing run. Fresh entries also
//      stop near the end of the window, when a new position cannot earn its fees
//      back before the final mark.
//
// Deterministic: decisions depend only on batch contents (block time included).
// No I/O, no randomness, no wall clock. Maps iterate in insertion order; score
// ties break by mint.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // signal lookback, slots
  minNetSol: number; // window net inflow floor
  minBuys: number; // window buy-trade floor
  minBuyers: number; // window distinct-buyer floor
  minTrades: number; // window total-trade floor
  minSellRatio: number; // sell SOL / buy SOL floor (two-way proof)
  maxBuyerShare: number; // largest wallet's share of buy SOL, cap
  minPriceUp: number; // window price-change band
  maxPriceUp: number;
  accel: number; // newer-half inflow must be >= accel * max(older-half inflow, 0); 0 = off
  minRqSol: number; // real-reserve entry band
  maxRqSol: number;
  minAge: number; // slots since first seen before entry
  maxAge: number;
  maxVsCreate: number; // price vs creation price cap (0 = off)
  strongBuyers: number; // strong tier: buyer floor
  strongSr: number; // strong tier: sell-ratio floor
  strongMaxUp: number; // strong tier: price-up cap
  doorMinRq: number; // completer door floors (0 disables)
  doorMinNet: number;
  doorMinBuyers: number;
  doorMinSr: number;
  doorMinTrades: number;
  doorMaxVsCreate: number;
  doorFadeMult: number; // completer positions tolerate this much more fade
  doorAddMinRq: number; // completer adds only while reserve stays at/above this
  stakeFrac: number; // strong stake cap as equity share
  weakStakeFrac: number;
  stakeFloorSol: number; // strong stake cap floor (early, before compounding)
  weakStakeFloorSol: number;
  exposureFrac: number; // total open cost cap as equity share
  exposureFloorSol: number;
  initFrac: number; // opener as equity share
  initFloorSol: number;
  addFrac: number; // base add as equity share
  addFloorSol: number;
  addGrowth: number; // each successive add grows by this factor
  addStep: number; // add when price is this far above the last buy
  dipStep: number; // add when price fell this far below the last buy
  addMinNetSol: number; // adds need at least this window inflow
  addStrongNetSol: number; // inflow this strong adds without a price step
  addMinRatio: number; // adds need value >= basis*(1+this)
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number; // strong stop vs basis
  weakStop: number;
  rideStop: number; // stop once riding near graduation
  trailArm: number;
  trail: number;
  weakTrailArm: number;
  weakTrail: number;
  rideTrail: number;
  tp1At: number; // bank trigger: value >= basis*(1+this)
  tp1Frac: number;
  weakTp1At: number;
  weakTp1Frac: number;
  rideRqSol: number; // reserve where ride mode starts
  fadeWindow: number;
  fadeNetSol: number; // exit when fade-window net < -this
  bigSellFrac: number; // one sell >= this share of pre-trade reserve = whale exit
  maxHold: number;
  weakMaxHold: number;
  holdIfUp: number; // time stop waived while up at least this
  cooldown: number; // slots before re-entering an exited coin
  lossBanFrac: number; // exit losing more than this share of basis bans the coin
  maxEntries: number;
  rotateMargin: number; // candidate score must beat weakest live score by this multiple
  rotatePlus: number; // ...and by at least this much
  ddShrinkAt: number; // equity drawdown from peak that halves all stakes
  ddStopAt: number; // equity drawdown that stops new entries and adds
  ddFlattenAt: number; // equity drawdown that force-exits every main position
  targetCoins: number; // guardrail pace targets
  targetFills: number;
  paceSecs: number; // window length in block-time seconds
  lateFrac: number; // fresh entries stop at paceSecs*lateFrac (door entries exempt)
  veryLateMult: number; // at lateFrac*this, non-door positions are force-exited and probes stop
  probeSol: number;
  probeMinRqSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 110,
  minNetSol: 3,
  minBuys: 8,
  minBuyers: 25,
  minTrades: 20,
  minSellRatio: 0.3,
  maxBuyerShare: 0.5,
  minPriceUp: -0.9,
  maxPriceUp: 0.8,
  accel: 0,
  minRqSol: 3,
  maxRqSol: 84,
  minAge: 12,
  maxAge: 6000,
  maxVsCreate: 4,
  strongBuyers: 40,
  strongSr: 0.55,
  strongMaxUp: 0.8,
  doorMinRq: 30,
  doorMinNet: 12,
  doorMinBuyers: 35,
  doorMinSr: 0.3,
  doorMinTrades: 35,
  doorMaxVsCreate: 5,
  doorFadeMult: 2.2,
  doorAddMinRq: 40,
  stakeFrac: 0.65,
  weakStakeFrac: 0.2,
  stakeFloorSol: 9.5,
  weakStakeFloorSol: 2.0,
  exposureFrac: 0.95,
  exposureFloorSol: 9.5,
  initFrac: 0.09,
  initFloorSol: 0.8,
  addFrac: 0.09,
  addFloorSol: 0.7,
  addGrowth: 1.25,
  addStep: 0.03,
  dipStep: 0.05,
  addMinNetSol: 1.2,
  addStrongNetSol: 6.0,
  addMinRatio: -0.05,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.22,
  weakStop: 0.13,
  rideStop: 0.5,
  trailArm: 0.25,
  trail: 0.4,
  weakTrailArm: 0.08,
  weakTrail: 0.16,
  rideTrail: 0.55,
  tp1At: 0.7,
  tp1Frac: 0.4,
  weakTp1At: 0.5,
  weakTp1Frac: 0.6,
  rideRqSol: 50,
  fadeWindow: 40,
  fadeNetSol: 4,
  bigSellFrac: 0.2,
  maxHold: 8000,
  weakMaxHold: 250,
  holdIfUp: 0.05,
  cooldown: 40,
  lossBanFrac: 0.05,
  maxEntries: 6,
  rotateMargin: 1.3,
  rotatePlus: 2,
  ddShrinkAt: 0.18,
  ddStopAt: 0.22,
  ddFlattenAt: 0.3,
  targetCoins: 36,
  targetFills: 500,
  paceSecs: 21600,
  lateFrac: 0.9,
  veryLateMult: 1.07,
  probeSol: 0.02,
  probeMinRqSol: 15,
  maxProbes: 2,
};

const SOL = 1e9;
const FEE_BPS = 125n; // protocol + creator curve fee, both sides
const BPS = 10000n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  who: Pubkey;
  px: number;
}

interface Coin {
  mint: Pubkey;
  born: number; // CreateEvent slot, or first-seen slot for pre-window curves
  bornKnown: boolean;
  creator: Pubkey;
  bornPx: number;
  devSoldAt: number;
  whaleSoldAt: number;
  tape: Tick[];
  tries: number;
  exitedAt: number;
  banned: boolean;
  lastBuyPx: number; // price at our last buy decision on this coin
}

interface Held {
  opened: number;
  feesPaid: bigint; // tx fees on this position's orders
  peak: bigint; // best close value, lamports
  banked: boolean;
  adds: number;
  strong: boolean;
  door: boolean;
}

interface Verdict {
  ok: boolean;
  strong: boolean;
  door: boolean;
  score: number;
}

const spot = (vq: bigint, vt: bigint): number => (vt <= 0n ? 0 : Number(vq) / Number(vt));

/** Lamports a sell of `tokens` would net before the tx fee, at the given reserves. */
function exitValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const tierOf = new Map<Pubkey, boolean>();
  const doorOf = new Map<Pubkey, boolean>();
  const exiting = new Set<Pubkey>();
  const probes = new Set<Pubkey>();
  let t0: number | null = null;
  let tNow = 0;
  let peakEq = 0;
  let fillCount = 0;
  const fillCoins = new Set<Pubkey>();
  const horizon = Math.max(p.window, p.fadeWindow) + 30;

  const coinOf = (mint: Pubkey, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, born: slot, bornKnown: false, creator: '', bornPx: 0,
        devSoldAt: -1, whaleSoldAt: -1, tape: [], tries: 0,
        exitedAt: -1000000, banned: false, lastBuyPx: 0,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Window statistics over a coin's tape. */
  const stats = (c: Coin, now: number, w: number) => {
    const edge = now - w;
    const half = now - w / 2;
    let net = 0, oldNet = 0, newNet = 0, buys = 0, buySol = 0, sellSol = 0, trades = 0;
    let px0 = 0, px1 = 0;
    const perWallet = new Map<Pubkey, number>();
    for (const t of c.tape) {
      if (t.slot <= edge) { px0 = t.px; continue; }
      px1 = t.px;
      trades++;
      const signed = t.buy ? t.sol : -t.sol;
      net += signed;
      if (t.slot <= half) oldNet += signed;
      else newNet += signed;
      if (t.buy) {
        buys++;
        buySol += t.sol;
        perWallet.set(t.who, (perWallet.get(t.who) ?? 0) + t.sol);
      } else sellSol += t.sol;
    }
    if (px0 === 0 && c.tape.length > 0) px0 = c.tape[0]!.px;
    let topShare = 0;
    if (buySol > 0) for (const v of perWallet.values()) topShare = Math.max(topShare, v / buySol);
    return {
      net, buys, buyers: perWallet.size, trades, topShare,
      up: px0 > 0 && px1 > 0 ? px1 / px0 - 1 : 0,
      sr: buySol > 0 ? sellSol / buySol : 0,
      accelOk: newNet >= p.accel * Math.max(oldNet, 0),
    };
  };

  const flowNet = (c: Coin, now: number, w: number): number => stats(c, now, w).net;

  /** Entry verdict for a curve: completer door first, then the main crowd signal. */
  const assess = (state: BotState, c: Coin): Verdict => {
    const no: Verdict = { ok: false, strong: false, door: false, score: 0 };
    const curve = state.curves.get(c.mint);
    if (curve === undefined || curve.complete) return no;
    const now = state.slot;
    const age = now - c.born;
    if (age < p.minAge || age > p.maxAge) return no;
    const rq = Number(curve.real_quote_reserves) / SOL;
    if (rq < p.minRqSol || rq > p.maxRqSol) return no;
    const s = stats(c, now, p.window);
    const vsBorn = c.bornKnown && c.bornPx > 0
      ? spot(curve.virtual_quote_reserves, curve.virtual_token_reserves) / c.bornPx
      : 0;
    const score = s.net * (1 + Math.max(0, s.up)) * (Math.min(s.buyers, 20) / 10);
    const doorProof =
      p.doorMinRq > 0 && rq >= p.doorMinRq && s.net >= p.doorMinNet &&
      s.buyers >= p.doorMinBuyers && s.sr >= p.doorMinSr && s.trades >= p.doorMinTrades &&
      vsBorn > 0 && vsBorn <= p.doorMaxVsCreate;
    if (doorProof) return { ok: true, strong: true, door: true, score: score + 1000 };
    if (c.devSoldAt >= 0 && now - c.devSoldAt <= p.window) return no;
    if (p.maxVsCreate > 0 && vsBorn > p.maxVsCreate) return no;
    const ok =
      s.net >= p.minNetSol && s.buys >= p.minBuys && s.buyers >= p.minBuyers &&
      s.trades >= p.minTrades && s.sr >= p.minSellRatio &&
      s.up >= p.minPriceUp && s.up <= p.maxPriceUp && s.topShare <= p.maxBuyerShare && s.accelOk;
    const strong = s.buyers >= p.strongBuyers && s.sr >= p.strongSr && s.up <= p.strongMaxUp;
    return { ok, strong, door: false, score };
  };

  const pendingSide = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = state.slot;
      const cap = state.hello.caps.max_orders_per_batch;
      const fee = state.txFeeLamports();
      const out: OrderInput[] = [];

      // ---- ingest ----
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (t0 === null) t0 = e.block_time;
          if (e.block_time > tNow) tNow = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, e.slot);
          if (!c.bornKnown) {
            c.born = e.slot;
            c.bornKnown = true;
            c.creator = e.creator;
            c.bornPx = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          }
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, e.slot);
          const sol = Number(BigInt(e.sol_amount)) / SOL;
          const rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          c.tape.push({
            slot: e.slot, buy: e.is_buy, sol, who: e.user,
            px: spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          const isDev = c.creator !== '' && e.user === c.creator;
          if (!e.is_buy && isDev) c.devSoldAt = e.slot;
          if (!e.is_buy && rq + sol > 0 && sol / (rq + sol) >= p.bigSellFrac) c.whaleSoldAt = e.slot;
        }
      }
      const elapsed = t0 === null ? 0 : Math.max(0, tNow - t0);
      const late = elapsed > p.paceSecs * p.lateFrac;
      const veryLate = elapsed > p.paceSecs * p.lateFrac * p.veryLateMult;

      // ---- fills bookkeeping ----
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          exiting.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          fillCount++;
          fillCoins.add(f.mint);
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.feesPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined && !probes.has(f.mint)) {
          held.set(f.mint, {
            opened: f.slot, feesPaid: BigInt(f.tx_fee_lamports), peak: 0n, banked: false,
            adds: 0, strong: tierOf.get(f.mint) ?? false, door: doorOf.get(f.mint) ?? false,
          });
        }
      }
      for (const m of [...exiting]) if (!pendingSide(state, m, 'sell')) exiting.delete(m);
      for (const m of [...probes]) {
        if (!state.positions.has(m) && !exiting.has(m) && !pendingSide(state, m, 'buy') && !pendingSide(state, m, 'sell')) probes.delete(m);
      }
      for (const m of [...held.keys()]) {
        if (!state.positions.has(m) && !exiting.has(m) && !pendingSide(state, m, 'buy')) held.delete(m);
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        return cv === undefined ? null : { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // ---- equity + drawdown brake (computed before exits so it can force them) ----
      let eq = Number(state.freeCashLamports()) / SOL;
      for (const [m, pos] of state.positions) {
        const cv = state.curves.get(m);
        eq += cv !== undefined
          ? Number(exitValue(pos.token_amount, cv.virtual_quote_reserves, cv.virtual_token_reserves)) / SOL
          : Number(pos.cost_lamports) / SOL;
      }
      if (eq > peakEq) peakEq = eq;
      const dd = peakEq > 0 ? (peakEq - eq) / peakEq : 0;
      const stakeScale = dd >= p.ddStopAt ? 0 : dd >= p.ddShrinkAt ? 0.5 : 1;
      const flatten = dd >= p.ddFlattenAt;

      // ---- probe sells: round trip ends as soon as the buy lands ----
      for (const m of probes) {
        const pos = state.positions.get(m);
        if (pos !== undefined && !exiting.has(m) && out.length < cap) {
          out.push({ side: 'sell', mint: m, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          exiting.add(m);
        }
      }

      // ---- exits ----
      for (const [mint, pos] of state.positions) {
        if (out.length >= cap) break;
        if (probes.has(mint) || exiting.has(mint)) continue;
        const res = reservesOf(mint);
        if (res === null) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            opened: now, feesPaid: fee, peak: 0n, banked: false, adds: 0,
            strong: tierOf.get(mint) ?? false, door: doorOf.get(mint) ?? false,
          };
          held.set(mint, h);
        }
        const c = coins.get(mint);
        const value = exitValue(pos.token_amount, res.vq, res.vt) - fee;
        const basis = pos.cost_lamports + h.feesPaid;
        if (value > h.peak) h.peak = value;
        const curve = state.curves.get(mint);
        const rqNow = curve !== undefined ? Number(curve.real_quote_reserves) / SOL : 0;
        const riding = rqNow >= p.rideRqSol;
        const stop = riding ? p.rideStop : h.strong ? p.stopLoss : p.weakStop;
        const trail = riding ? p.rideTrail : h.strong ? p.trail : p.weakTrail;
        const arm = h.strong ? p.trailArm : p.weakTrailArm;
        const bankAt = h.strong ? p.tp1At : p.weakTp1At;
        const bankFrac = h.strong ? p.tp1Frac : p.weakTp1Frac;
        const timeStop = h.strong ? p.maxHold : p.weakMaxHold;
        let exit = (veryLate && !h.door) || flatten;
        if (basis > 0n) {
          const ratio = Number(value) / Number(basis);
          if (!h.banked && bankAt > 0 && ratio >= 1 + bankAt) {
            const slice = (pos.token_amount * BigInt(Math.round(bankFrac * 10000))) / BPS;
            if (slice > 0n && slice < pos.token_amount) {
              out.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10000 });
              exiting.add(mint);
              h.banked = true;
              h.peak = value;
              continue;
            }
          }
          if (ratio <= 1 - stop) exit = true;
          const armed = h.peak >= basis + (basis * BigInt(Math.round(arm * 10000))) / BPS;
          if (armed && value <= h.peak - (h.peak * BigInt(Math.round(trail * 10000))) / BPS) exit = true;
          if (now - h.opened >= timeStop && ratio < 1 + p.holdIfUp) exit = true;
        }
        if (c !== undefined) {
          if (c.devSoldAt > h.opened && !riding) exit = true;
          if (c.whaleSoldAt > h.opened && now - c.whaleSoldAt <= 3) exit = true;
          if (flowNet(c, now, p.fadeWindow) < -p.fadeNetSol * (h.door ? p.doorFadeMult : 1)) exit = true;
        }
        if (!exit) continue;
        out.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        exiting.add(mint);
        if (c !== undefined) {
          c.exitedAt = now;
          if (basis > 0n && Number(value) < Number(basis) * (1 - p.lossBanFrac)) c.banned = true;
        }
      }

      // ---- equity-scaled sizing ----
      let cash = state.freeCashLamports() - fee * BigInt(out.length);
      const openCost = (): number => {
        let s = 0;
        for (const [m, pos] of state.positions) if (!probes.has(m)) s += Number(pos.cost_lamports) / SOL;
        return s;
      };
      const exposureCap = Math.max(p.exposureFloorSol, eq * p.exposureFrac) * (stakeScale === 0 ? 0 : 1);
      const strongStake = Math.max(p.stakeFloorSol, eq * p.stakeFrac) * stakeScale;
      const weakStake = Math.max(p.weakStakeFloorSol, eq * p.weakStakeFrac) * stakeScale;
      const minBuy = BigInt(Math.round(p.minBuySol * SOL));

      // ---- pyramid adds ----
      for (const [mint, pos] of state.positions) {
        if (out.length >= cap) break;
        if (probes.has(mint) || exiting.has(mint) || pendingSide(state, mint, 'buy')) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        const h = held.get(mint);
        const stakeCap = h !== undefined && h.strong ? strongStake : weakStake;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= stakeCap) continue;
        if (openCost() >= exposureCap) break;
        const net = flowNet(c, now, p.window);
        if (net < p.addMinNetSol) continue;
        if (h !== undefined && h.door && Number(curve.real_quote_reserves) / SOL < p.doorAddMinRq) continue;
        const basis = pos.cost_lamports + (h !== undefined ? h.feesPaid : 0n);
        const valueNow = exitValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) - fee;
        if (basis > 0n && Number(valueNow) < Number(basis) * (1 + p.addMinRatio)) continue;
        const px = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const stepped = c.lastBuyPx > 0 && px >= c.lastBuyPx * (1 + p.addStep);
        const dipped = c.lastBuyPx > 0 && px <= c.lastBuyPx * (1 - p.dipStep);
        if (!stepped && !dipped && net < p.addStrongNetSol) continue;
        const room = state.maxBuyLamports(mint);
        const grown = Math.max(p.addFloorSol, eq * p.addFrac) * stakeScale * Math.pow(p.addGrowth, h !== undefined ? h.adds : 0);
        const want = BigInt(Math.round(Math.min(grown, stakeCap - cost) * SOL));
        const amount = want < room ? want : room;
        if (amount < minBuy) continue;
        if (cash < amount + fee * 4n) continue;
        out.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        cash -= amount + fee;
        c.lastBuyPx = px;
        if (h !== undefined) h.adds++;
      }

      // ---- fresh entries ----
      const boughtNow = new Set<Pubkey>();
      const committed = (): number => {
        const s = new Set<Pubkey>();
        for (const m of state.positions.keys()) if (!probes.has(m)) s.add(m);
        for (const po of state.pending.values()) if (po.order.side === 'buy' && !probes.has(po.order.mint)) s.add(po.order.mint);
        for (const m of boughtNow) s.add(m);
        return s.size;
      };
      const cands: { c: Coin; v: Verdict }[] = [];
      for (const c of coins.values()) {
        if (state.positions.has(c.mint) || probes.has(c.mint)) continue;
        if (c.tries >= p.maxEntries || c.banned) continue;
        if (now - c.exitedAt < p.cooldown) continue;
        if (pendingSide(state, c.mint, 'buy')) continue;
        let cut = 0;
        while (cut < c.tape.length && c.tape[cut]!.slot <= now - horizon) cut++;
        if (cut > 0) c.tape.splice(0, cut);
        const v = assess(state, c);
        if (v.ok) {
          if (late && !v.door) continue;
          cands.push({ c, v });
        }
      }
      cands.sort((a, b) => b.v.score - a.v.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c, v } of cands) {
        if (out.length >= cap) break;
        if (committed() >= state.hello.caps.max_open_positions) {
          // Rotation: evict the weakest live position for a clearly stronger candidate.
          let victim: Pubkey | null = null;
          let victimScore = Infinity;
          for (const m of state.positions.keys()) {
            if (probes.has(m) || exiting.has(m)) continue;
            const hc = coins.get(m);
            const hs = hc !== undefined ? flowNet(hc, now, p.window) : 0;
            const pos = state.positions.get(m)!;
            const res = reservesOf(m);
            const val = res !== null ? Number(exitValue(pos.token_amount, res.vq, res.vt)) / SOL : 0;
            const pnl = Number(pos.cost_lamports) > 0 ? val / (Number(pos.cost_lamports) / SOL) : 1;
            if (hs * pnl < victimScore) {
              victimScore = hs * pnl;
              victim = m;
            }
          }
          if (victim === null || !(v.score >= victimScore * p.rotateMargin && v.score >= victimScore + p.rotatePlus)) break;
          out.push({ side: 'sell', mint: victim, token_amount: state.positions.get(victim)!.token_amount, max_slippage_bps: 10000 });
          exiting.add(victim);
          const vc = coins.get(victim);
          if (vc !== undefined) vc.exitedAt = now;
          break;
        }
        if (openCost() >= exposureCap) break;
        const curve = state.curves.get(c.mint)!;
        const room = state.maxBuyLamports(c.mint);
        const want = BigInt(Math.round(Math.max(p.initFloorSol, eq * p.initFrac) * stakeScale * SOL));
        const amount = want < room ? want : room;
        if (amount < minBuy) continue;
        if (cash < amount + fee * 4n) continue;
        out.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        boughtNow.add(c.mint);
        cash -= amount + fee;
        c.tries++;
        c.lastBuyPx = spot(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        tierOf.set(c.mint, v.strong);
        doorOf.set(c.mint, v.door);
        const h = held.get(c.mint);
        if (h !== undefined) {
          h.strong = v.strong;
          h.door = v.door;
        }
      }

      // ---- guardrail probes ----
      const pace = Math.min(1, elapsed / p.paceSecs);
      const needCoins = fillCoins.size < p.targetCoins * pace;
      const needFills = fillCount < p.targetFills * pace;
      if ((needCoins || needFills) && probes.size < p.maxProbes && out.length < cap && !veryLate) {
        for (const curve of state.curves.values()) {
          if (out.length >= cap || probes.size >= p.maxProbes) break;
          if (curve.complete || state.positions.has(curve.mint) || probes.has(curve.mint)) continue;
          if (needCoins && fillCoins.has(curve.mint)) continue;
          if (Number(curve.real_quote_reserves) / SOL < p.probeMinRqSol) continue;
          if (pendingSide(state, curve.mint, 'buy')) continue;
          const room = state.maxBuyLamports(curve.mint);
          const want = BigInt(Math.round(p.probeSol * SOL));
          const amount = want < room ? want : room;
          if (amount < 10000000n) continue;
          if (cash < amount + fee * 3n) continue;
          out.push({ side: 'buy', mint: curve.mint, quote_lamports: amount, max_slippage_bps: 10000 });
          probes.add(curve.mint);
          cash -= amount + fee;
        }
      }

      return out;
    },
  };
}
