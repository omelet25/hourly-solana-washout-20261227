// Hourly Solana Trading Bot Sprint (Dec 26) - bars-replay/v1
//
// Strategy: a washout dip rider. Cash is the default state; capital is
// deployed in staged tranches (probe, then up to two adds) into names
// that have drawn down deeply from their 24-hour high and stopped
// freefalling, and exits on rebound, trailing stop, hard stop, or
// time. A drawdown brake halves then stops new buys, position sizes
// shrink when hourly volatility rises, losing exits trigger a longer
// cooldown so the same falling name is not caught repeatedly, and a
// minimum trade-pace heartbeat keeps even a perfectly flat window
// above the activity floor with small rotating buys and trims whose
// total cost is a few USDC.
//
// The engine also implements optional core-basket and momentum-sleeve
// variants. Thirteen parameter sets were compared on 108 synthetic
// 72-hour windows (10 market regimes plus perturbed and held-out
// seeds); the always-on core dragged in every regime except a clean
// uptrend, and a deeper entry threshold beat the shallower one on both
// tuning and held-out windows, so the selected set is the concentrated
// deep-dip rider.
//
// The decision core is causal and deterministic: it only reads bars up
// to the current one, uses no randomness, no wall clock, and breaks
// every tie by symbol name. The protocol adapter at the bottom speaks
// agent-fun/bars-replay/v1: it reads a hello line, then one batch line
// per bar on stdin, and answers each batch immediately with one reply
// line of orders on stdout, echoing the batch seq. Orders decided on
// a batch fill at the next bar's open; the account and fills carried
// by each batch are the authoritative cash and holdings fed back into
// the strategy, so the core never trades on its own fill assumptions.

export type Bar = {
  symbol: string;
  t: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type Order = {
  symbol: string;
  side: "buy" | "sell";
  notionalUsd: number;
};

export type Observation = {
  barsBySymbol: Map<string, Bar[]>;
  cash: number;
  positions: Map<string, number>; // symbol -> quantity held
  barIndex: number; // 0-based index of the current bar in the window
};

export type Params = {
  corePct: number; // core weight per symbol, fraction of equity (0 = no core)
  coreTopK: number; // 0 = all symbols, otherwise only top-K by 24h return
  probePct: number; // first dip tranche, fraction of equity
  addPct: number; // second dip tranche
  add2Pct: number; // third dip tranche (0 = disabled)
  dipDD: number; // drawdown-from-24h-high entry threshold (fraction, at 1.4%/h vol)
  takeProfit: number; // rebound exit from dip reference price (fraction)
  maxHold: number; // bars before time exit
  stopLoss: number; // hard stop from dip reference price (fraction)
  maxDipPositions: number;
  momPct?: number; // momentum sleeve tranche per name (0/undefined = off)
};

export const PARAM_SETS: Record<string, Params> = {
  A_dip: {
    corePct: 0, coreTopK: 0, probePct: 0.10, addPct: 0.08, add2Pct: 0.05,
    dipDD: 0.07, takeProfit: 0.045, maxHold: 20, stopLoss: 0.09, maxDipPositions: 4,
  },
  C_core28: {
    corePct: 0.04, coreTopK: 0, probePct: 0.08, addPct: 0.07, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.045, maxHold: 20, stopLoss: 0.09, maxDipPositions: 4,
  },
  C_core42: {
    corePct: 0.06, coreTopK: 0, probePct: 0.09, addPct: 0.08, add2Pct: 0,
    dipDD: 0.06, takeProfit: 0.055, maxHold: 24, stopLoss: 0.10, maxDipPositions: 4,
  },
  C_cons: {
    corePct: 0.025, coreTopK: 0, probePct: 0.06, addPct: 0.05, add2Pct: 0.03,
    dipDD: 0.085, takeProfit: 0.035, maxHold: 16, stopLoss: 0.075, maxDipPositions: 4,
  },
  D_top4: {
    corePct: 0.07, coreTopK: 4, probePct: 0.08, addPct: 0.07, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.045, maxHold: 20, stopLoss: 0.09, maxDipPositions: 4,
  },
  A_big: {
    corePct: 0, coreTopK: 0, probePct: 0.12, addPct: 0.09, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.06, maxHold: 24, stopLoss: 0.10, maxDipPositions: 3,
  },
  C_lite: {
    corePct: 0.025, coreTopK: 0, probePct: 0.10, addPct: 0.08, add2Pct: 0.05,
    dipDD: 0.07, takeProfit: 0.055, maxHold: 22, stopLoss: 0.09, maxDipPositions: 4,
  },
  C_run: {
    corePct: 0.04, coreTopK: 0, probePct: 0.08, addPct: 0.07, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.07, maxHold: 24, stopLoss: 0.09, maxDipPositions: 4,
  },
  A_big2: {
    corePct: 0, coreTopK: 0, probePct: 0.12, addPct: 0.09, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.05, maxHold: 20, stopLoss: 0.095, maxDipPositions: 3,
  },
  C_tiny: {
    corePct: 0.015, coreTopK: 0, probePct: 0.12, addPct: 0.09, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.05, maxHold: 20, stopLoss: 0.095, maxDipPositions: 3,
  },
  E_mom: {
    corePct: 0, coreTopK: 0, probePct: 0.12, addPct: 0.09, add2Pct: 0.04,
    dipDD: 0.07, takeProfit: 0.05, maxHold: 20, stopLoss: 0.095, maxDipPositions: 3,
    momPct: 0.08,
  },
  F_deep: {
    corePct: 0, coreTopK: 0, probePct: 0.12, addPct: 0.09, add2Pct: 0.04,
    dipDD: 0.084, takeProfit: 0.06, maxHold: 24, stopLoss: 0.10, maxDipPositions: 3,
  },
  F_deep2: {
    corePct: 0, coreTopK: 0, probePct: 0.13, addPct: 0.10, add2Pct: 0.04,
    dipDD: 0.084, takeProfit: 0.055, maxHold: 24, stopLoss: 0.10, maxDipPositions: 3,
  },
};

// Selected after local candidate comparison (see candidates.md).
export const SELECTED_PARAMS = "F_deep";

const MAX_WEIGHT = 0.235; // internal cap, buffer under the 25% rule
const MAX_DEPLOYED = 0.88; // keep a cash reserve
const MIN_NOTIONAL = 25; // well above the 1 USDC minimum trade
const MAX_ORDERS_PER_BAR = 8; // internal cap, buffer under the 16 limit
const VOL_BASELINE = 0.014; // hourly volatility the thresholds are calibrated at

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function isValidPrice(x: number): boolean {
  return Number.isFinite(x) && x > 0;
}

type Features = {
  n: number;
  close: number;
  ret1: number;
  ret3: number;
  ret6: number;
  ret12: number;
  ret24: number;
  drawdown24: number;
  vol: number; // stdev of hourly returns, NaN when history is too short
};

function computeFeatures(bars: Bar[]): Features {
  const closes: number[] = [];
  for (const b of bars) {
    if (isValidPrice(b.close)) closes.push(b.close);
  }
  const n = closes.length;
  const close = n > 0 ? closes[n - 1] : NaN;
  const ret = (k: number): number =>
    n > k && isValidPrice(closes[n - 1 - k]) ? close / closes[n - 1 - k] - 1 : NaN;
  let drawdown24 = NaN;
  if (n >= 6) {
    let peak = 0;
    for (let i = Math.max(0, n - 24); i < n; i++) {
      if (closes[i] > peak) peak = closes[i];
    }
    if (peak > 0) drawdown24 = close / peak - 1;
  }
  let vol = NaN;
  const rets: number[] = [];
  for (let i = Math.max(1, n - 24); i < n; i++) {
    if (isValidPrice(closes[i - 1])) rets.push(closes[i] / closes[i - 1] - 1);
  }
  if (rets.length >= 6) {
    let mean = 0;
    for (const r of rets) mean += r;
    mean /= rets.length;
    let sq = 0;
    for (const r of rets) sq += (r - mean) * (r - mean);
    vol = Math.sqrt(sq / rets.length);
  }
  return {
    n, close,
    ret1: ret(1), ret3: ret(3), ret6: ret(6), ret12: ret(12), ret24: ret(24),
    drawdown24, vol,
  };
}

function meanFinite(xs: number[]): number {
  let sum = 0;
  let count = 0;
  for (const x of xs) {
    if (Number.isFinite(x)) { sum += x; count++; }
  }
  return count > 0 ? sum / count : NaN;
}

function medianFinite(xs: number[]): number {
  const ok = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (ok.length === 0) return NaN;
  const mid = Math.floor(ok.length / 2);
  return ok.length % 2 === 1 ? ok[mid] : (ok[mid - 1] + ok[mid]) / 2;
}

type SymbolState = {
  stage: number; // 0 flat, 1 core, 2 probe, 3 add1, 4 add2
  refPrice: number; // weighted average dip entry price
  dipNotional: number; // approximate quote amount in dip tranches
  peakPrice: number; // highest close since dip entry
  entryBar: number;
  lastBuyBar: number;
  lastBuyPrice: number;
  cooldownUntil: number;
  lastExitDrawdown: number;
  lastPrice: number;
  tpAtEntry: number;
  stopAtEntry: number;
  addStepAtEntry: number;
};

function freshState(): SymbolState {
  return {
    stage: 0, refPrice: 0, dipNotional: 0, peakPrice: 0, entryBar: -1,
    lastBuyBar: -100, lastBuyPrice: 0, cooldownUntil: -1,
    lastExitDrawdown: 0, lastPrice: 0, tpAtEntry: 0, stopAtEntry: 0,
    addStepAtEntry: 0.055,
  };
}

// What the adapter reports back when an order the strategy issued did
// not fill (harness rejection, or an adapter-side cap/minimum drop).
// The strategy updates its stage optimistically when it issues an
// order; this lets it roll that back instead of trading on a phantom
// position or a phantom exit.
export type RejectedOrder = {
  symbol: string;
  side: "buy" | "sell";
  barIndex: number; // trading bar index the order was decided on
  notionalUsd: number;
  decisionClose: number;
  fullSell: boolean; // sell was for (nearly) the whole holding
  reason?: string;
};

export type Strategy = {
  step: (obs: Observation) => Order[];
  tradesIssued: () => number;
  noteRejected: (info: RejectedOrder) => void;
};

export function createStrategy(params: Params): Strategy {
  const states = new Map<string, SymbolState>();
  let trades = 0;
  let peakEquity = 0;
  let lastHeartbeatBar = -100;
  let lastBrakeTrimBar = -100;

  function stateOf(symbol: string): SymbolState {
    let st = states.get(symbol);
    if (!st) {
      st = freshState();
      states.set(symbol, st);
    }
    return st;
  }

  function step(obs: Observation): Order[] {
    const orders: Order[] = [];
    const barIndex = obs.barIndex;

    // Deterministic symbol order; only symbols with a valid latest close
    // are tradable this bar.
    const symbols = [...obs.barsBySymbol.keys()].sort();
    const feats = new Map<string, Features>();
    for (const sym of symbols) {
      const bars = obs.barsBySymbol.get(sym) ?? [];
      const f = computeFeatures(bars);
      feats.set(sym, f);
      if (isValidPrice(f.close)) stateOf(sym).lastPrice = f.close;
    }
    const tradable = symbols.filter((s) => isValidPrice(feats.get(s)?.close ?? NaN));

    // Equity from cash plus marked positions. A held symbol whose bar is
    // missing is marked at its last valid price and not traded.
    let equity = Number.isFinite(obs.cash) ? obs.cash : 0;
    const positionValue = new Map<string, number>();
    for (const sym of symbols) {
      const qty = obs.positions.get(sym) ?? 0;
      const px = feats.get(sym)?.close;
      const mark = isValidPrice(px ?? NaN) ? (px as number) : stateOf(sym).lastPrice;
      const value = qty > 0 && isValidPrice(mark) ? qty * mark : 0;
      positionValue.set(sym, value);
      equity += value;
    }
    if (!(equity > 0)) return orders;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    // Cash brake: halve new buys past -3.5% from peak, stop past -6%.
    const brakeScale = drawdown < 0.035 ? 1 : drawdown < 0.06 ? 0.5 : 0;

    // Reconcile internal stage with actual holdings (fills, rejections,
    // or an externally managed portfolio).
    for (const sym of symbols) {
      const st = stateOf(sym);
      const qty = obs.positions.get(sym) ?? 0;
      // Sub-dollar remnants left by fill rounding are below the minimum
      // trade size; treat them as flat so they cannot block re-entry
      // (or the minimum-trade heartbeat) forever.
      const dustRemnant = qty > 0 && (positionValue.get(sym) ?? 0) < 1;
      if (qty > 0 && !dustRemnant && st.stage === 0) {
        st.stage = 1;
        st.entryBar = barIndex;
        st.refPrice = st.lastPrice;
      } else if ((qty <= 0 || dustRemnant) && st.stage > 0
        && barIndex > st.lastBuyBar + 1) {
        st.stage = 0;
        st.dipNotional = 0;
      }
    }

    // Basket context.
    const basketRet24 = meanFinite(tradable.map((s) => feats.get(s)?.ret24 ?? NaN));
    const basketRet12 = meanFinite(tradable.map((s) => feats.get(s)?.ret12 ?? NaN));
    const basketRet6 = meanFinite(tradable.map((s) => feats.get(s)?.ret6 ?? NaN));
    const basketTrend = Number.isFinite(basketRet24) ? basketRet24
      : Number.isFinite(basketRet12) ? basketRet12 : basketRet6;
    const breadthBase = tradable
      .map((s) => feats.get(s)?.ret12 ?? NaN)
      .filter((x) => Number.isFinite(x));
    const breadth = breadthBase.length > 0
      ? breadthBase.filter((x) => x > 0).length / breadthBase.length
      : NaN;
    const basketRet1Median = medianFinite(tradable.map((s) => feats.get(s)?.ret1 ?? NaN));

    // Projected portfolio after this bar's orders. Sell proceeds are not
    // credited toward same-bar buys (execution order inside a bar is not
    // assumed), which keeps cash non-negative under any fill order.
    let projectedCash = Number.isFinite(obs.cash) ? obs.cash : 0;
    let projectedDeployed = 0;
    for (const sym of symbols) projectedDeployed += positionValue.get(sym) ?? 0;
    const projectedValue = new Map(positionValue);

    function addOrder(sym: string, side: "buy" | "sell", notional: number): boolean {
      if (orders.length >= MAX_ORDERS_PER_BAR) return false;
      if (!Number.isFinite(notional) || notional <= 0) return false;
      let amount = Math.floor(notional * 100) / 100;
      if (side === "buy") {
        const roomByWeight = MAX_WEIGHT * equity - (projectedValue.get(sym) ?? 0);
        const roomByDeployed = MAX_DEPLOYED * equity - projectedDeployed;
        amount = Math.min(amount, projectedCash * 0.98, roomByWeight, roomByDeployed);
        amount = Math.floor(amount * 100) / 100;
        if (amount < MIN_NOTIONAL) return false;
        projectedCash -= amount;
        projectedDeployed += amount;
        projectedValue.set(sym, (projectedValue.get(sym) ?? 0) + amount);
      } else {
        amount = Math.min(amount, (projectedValue.get(sym) ?? 0) * 0.999);
        amount = Math.floor(amount * 100) / 100;
        if (amount < 1) return false;
        projectedDeployed -= amount;
        projectedValue.set(sym, (projectedValue.get(sym) ?? 0) - amount);
      }
      orders.push({ symbol: sym, side, notionalUsd: amount });
      trades++;
      return true;
    }

    function volScale(f: Features): number {
      if (!Number.isFinite(f.vol) || f.vol <= 0) return 1;
      return clamp(VOL_BASELINE / f.vol, 0.55, 1.25);
    }
    function thresholdScale(f: Features): number {
      if (!Number.isFinite(f.vol) || f.vol <= 0) return 1;
      return clamp(f.vol / VOL_BASELINE, 0.75, 1.5);
    }

    // ---- 1. Exits ------------------------------------------------------
    for (const sym of tradable) {
      const st = stateOf(sym);
      const f = feats.get(sym) as Features;
      const value = positionValue.get(sym) ?? 0;
      if (value <= 0 || st.stage === 0) continue;
      if (st.stage >= 2 && f.close > st.peakPrice) st.peakPrice = f.close;

      let sellAll = false;
      if (value < 30) {
        sellAll = true; // dust cleanup
      } else if (st.stage >= 2 && st.refPrice > 0) {
        const gain = f.close / st.refPrice - 1;
        const held = barIndex - st.entryBar;
        if (gain >= st.tpAtEntry) sellAll = true;
        else if (gain <= -st.stopAtEntry) sellAll = true;
        else if (st.peakPrice > 0 && st.peakPrice / st.refPrice - 1 >= 0.05
          && f.close <= st.peakPrice * 0.978) sellAll = true; // trailing
        else if (held >= params.maxHold && (gain > -0.01 || held >= params.maxHold + 8)) {
          sellAll = true; // time exit, extended while deeply underwater
        }
      } else if (st.stage === 1) {
        const symbolBroken = Number.isFinite(f.ret24) && f.ret24 < -0.10
          && Number.isFinite(f.drawdown24) && f.drawdown24 < -0.08;
        if (symbolBroken) sellAll = true;
      }

      if (sellAll) {
        if (addOrder(sym, "sell", value)) {
          const gainApprox = st.refPrice > 0 ? f.close / st.refPrice - 1 : 0;
          st.stage = 0;
          st.dipNotional = 0;
          // Longer pause after a losing exit: do not repeatedly catch
          // the same falling name.
          st.cooldownUntil = barIndex + (gainApprox < 0 ? 10 : 4);
          st.lastExitDrawdown = Number.isFinite(f.drawdown24) ? f.drawdown24 : 0;
        }
        continue;
      }
      // Weight trim: appreciation alone must not push a name over the
      // 25% cap; lock in the excess.
      const weight = value / equity;
      if (weight > 0.245) {
        addOrder(sym, "sell", (weight - 0.23) * equity);
        continue;
      }
      // Basket trend break: halve core exposure rather than dumping it
      // all into a washout low; dip entries can still buy the dislocation.
      const basketBroken = Number.isFinite(basketRet24) && basketRet24 < -0.06;
      if (basketBroken && st.stage === 1 && barIndex >= st.cooldownUntil
        && value > 0.02 * equity) {
        if (addOrder(sym, "sell", value * 0.5)) st.cooldownUntil = barIndex + 12;
        continue;
      }
      // Deep drawdown brake: trim core exposure once in a while.
      if (drawdown >= 0.08 && st.stage === 1 && barIndex - lastBrakeTrimBar >= 6
        && value > 0.02 * equity) {
        if (addOrder(sym, "sell", value * 0.5)) lastBrakeTrimBar = barIndex;
      }
    }

    // Minimum-trade pace: roughly one trade per nine bars keeps a quiet
    // 72-bar window above the eight-trade floor. Being behind pace also
    // relaxes the dip threshold a little (shallower pullbacks qualify).
    // Ahead of the naive pace, so the eighth trade is decided by about
    // bar 66 and can still fill inside a 72-bar window even if one
    // heartbeat order is rejected or delayed.
    const paceDesired = Math.floor((barIndex + 6) / 9);
    const paceDeficit = Math.max(0, paceDesired - trades);

    // ---- 2. Dip adds (existing positions first) ------------------------
    if (brakeScale > 0) {
      for (const sym of tradable) {
        const st = stateOf(sym);
        const f = feats.get(sym) as Features;
        if (st.stage !== 2 && st.stage !== 3) continue;
        const addPct = st.stage === 2 ? params.addPct : params.add2Pct;
        if (addPct <= 0) continue;
        if (barIndex - st.lastBuyBar < 3) continue;
        if (st.lastBuyPrice <= 0) continue;
        if (f.close > st.lastBuyPrice * (1 - st.addStepAtEntry)) continue;
        // Do not average down into a market-wide freefall hour.
        if (Number.isFinite(basketRet1Median) && basketRet1Median < -0.02) continue;
        if (Number.isFinite(f.ret1) && f.ret1 < -0.03) continue;
        const notional = addPct * equity * volScale(f) * brakeScale;
        if (addOrder(sym, "buy", notional)) {
          const spent = orders[orders.length - 1].notionalUsd;
          st.refPrice = (st.refPrice * st.dipNotional + f.close * spent)
            / (st.dipNotional + spent);
          st.dipNotional += spent;
          st.stage += 1;
          st.lastBuyBar = barIndex;
          st.lastBuyPrice = f.close;
        }
      }
    }

    // ---- 3. New dip entries --------------------------------------------
    if (brakeScale > 0) {
      const dipCount = tradable.filter((s) => stateOf(s).stage >= 2).length;
      const relax = Math.min(0.03, paceDeficit * 0.01);
      type Candidate = { sym: string; score: number };
      const candidates: Candidate[] = [];
      for (const sym of tradable) {
        const st = stateOf(sym);
        const f = feats.get(sym) as Features;
        if (st.stage >= 2) continue;
        if (f.n < 8 || !Number.isFinite(f.drawdown24)) continue;
        const threshold = (params.dipDD - relax) * thresholdScale(f);
        const deepDip = f.drawdown24 <= -threshold;
        const fastDrop = Number.isFinite(f.ret6) && f.ret6 <= -0.05 * thresholdScale(f)
          && f.drawdown24 <= -0.05 * thresholdScale(f);
        if (!deepDip && !fastDrop) continue;
        // Wait out the freefall itself; buy the washout, not the knife.
        if (Number.isFinite(f.ret1) && f.ret1 < -0.018) continue;
        if (Number.isFinite(f.ret3) && f.ret3 < -0.035 * thresholdScale(f)) continue;
        // Skip collapsed names whose 24h trend is broken beyond repair.
        if (Number.isFinite(f.ret24) && f.ret24 < -0.18) continue;
        // In a basket-wide washout, demand a deeper individual drawdown.
        const basketWashout = Number.isFinite(basketRet24) && basketRet24 < -0.10;
        if (basketWashout && f.drawdown24 > -0.10 * thresholdScale(f)) continue;
        if (barIndex < st.cooldownUntil
          && f.drawdown24 > st.lastExitDrawdown - 0.03) continue;
        candidates.push({ sym, score: -f.drawdown24 / thresholdScale(f) });
      }
      candidates.sort((a, b) => (b.score - a.score) || (a.sym < b.sym ? -1 : 1));
      let opened = dipCount;
      for (const cand of candidates) {
        if (opened >= params.maxDipPositions) break;
        const sym = cand.sym;
        const st = stateOf(sym);
        const f = feats.get(sym) as Features;
        const basketWashout = Number.isFinite(basketRet24) && basketRet24 < -0.10;
        const sizeScale = volScale(f) * brakeScale * (basketWashout ? 0.5 : 1);
        const notional = params.probePct * equity * sizeScale;
        if (addOrder(sym, "buy", notional)) {
          const spent = orders[orders.length - 1].notionalUsd;
          st.stage = 2;
          st.refPrice = f.close;
          st.dipNotional = spent;
          st.peakPrice = f.close;
          st.entryBar = barIndex;
          st.lastBuyBar = barIndex;
          st.lastBuyPrice = f.close;
          st.tpAtEntry = params.takeProfit * clamp(thresholdScale(f), 0.8, 1.4);
          st.stopAtEntry = params.stopLoss * clamp(thresholdScale(f), 0.8, 1.3);
          st.addStepAtEntry = 0.055 * clamp(thresholdScale(f), 0.8, 1.4);
          opened++;
        }
      }
    }

    // ---- 4. Core basket -------------------------------------------------
    const basketOk = (!Number.isFinite(basketTrend) || basketTrend > -0.01)
      && (!Number.isFinite(breadth) || breadth >= 0.5);
    if (params.corePct > 0 && brakeScale > 0 && barIndex >= 3 && basketOk) {
      const ranked = [...tradable].sort((a, b) => {
        const ra = feats.get(a)?.ret24;
        const rb = feats.get(b)?.ret24;
        const va = Number.isFinite(ra) ? (ra as number) : (feats.get(a)?.ret12 ?? -Infinity);
        const vb = Number.isFinite(rb) ? (rb as number) : (feats.get(b)?.ret12 ?? -Infinity);
        return (vb - va) || (a < b ? -1 : 1);
      });
      const eligible = new Set(
        params.coreTopK > 0 ? ranked.slice(0, params.coreTopK) : ranked,
      );
      for (const sym of tradable) {
        const st = stateOf(sym);
        const f = feats.get(sym) as Features;
        if (st.stage !== 0 || !eligible.has(sym)) continue;
        if (barIndex < st.cooldownUntil) continue;
        if (Number.isFinite(f.ret24) && f.ret24 < -0.12) continue;
        const notional = params.corePct * equity * brakeScale;
        if (addOrder(sym, "buy", notional)) {
          st.stage = 1;
          st.entryBar = barIndex;
          st.refPrice = f.close;
          st.lastBuyBar = barIndex;
          st.lastBuyPrice = f.close;
        }
      }
      // Periodic core rebalance: top up shrunken core, trim swollen core.
      if (barIndex >= 14 && barIndex % 12 === 2) {
        for (const sym of tradable) {
          const st = stateOf(sym);
          if (st.stage !== 1) continue;
          const weight = (projectedValue.get(sym) ?? 0) / equity;
          if (weight < params.corePct * 0.55) {
            addOrder(sym, "buy", (params.corePct - weight) * equity * brakeScale);
          } else if (weight > params.corePct * 1.9) {
            addOrder(sym, "sell", (weight - params.corePct * 1.4) * equity);
          }
        }
      }
    }

    // ---- 4b. Momentum sleeve (optional) ---------------------------------
    // Small tranche into confirmed strength near highs, only while the
    // basket breadth supports it. Managed with the same trailing/time
    // exits as dip positions, but never averaged down.
    const momPct = params.momPct ?? 0;
    if (momPct > 0 && brakeScale > 0 && barIndex >= 12
      && (!Number.isFinite(breadth) || breadth >= 0.5)) {
      const ranked = [...tradable]
        .filter((s) => stateOf(s).stage === 0 && barIndex >= stateOf(s).cooldownUntil)
        .filter((s) => {
          const f = feats.get(s) as Features;
          return Number.isFinite(f.ret12) && f.ret12 > 0.05
            && Number.isFinite(f.drawdown24) && f.drawdown24 > -0.03;
        })
        .sort((a, b) => {
          const ra = feats.get(a)?.ret12 ?? -Infinity;
          const rb = feats.get(b)?.ret12 ?? -Infinity;
          return (rb - ra) || (a < b ? -1 : 1);
        })
        .slice(0, 2);
      for (const sym of ranked) {
        const st = stateOf(sym);
        const f = feats.get(sym) as Features;
        const notional = momPct * equity * volScale(f) * brakeScale;
        if (addOrder(sym, "buy", notional)) {
          st.stage = 2;
          st.refPrice = f.close;
          st.dipNotional = orders[orders.length - 1].notionalUsd;
          st.peakPrice = f.close;
          st.entryBar = barIndex;
          st.lastBuyBar = barIndex;
          st.lastBuyPrice = f.close;
          st.tpAtEntry = 0.08;
          st.stopAtEntry = 0.06;
          st.addStepAtEntry = 0.5; // never average down a momentum tranche
        }
      }
    }

    // ---- 5. Minimum-trade heartbeat -------------------------------------
    const heartbeatGap = barIndex >= 54 ? 3 : 6;
    if (barIndex >= 14 && paceDeficit > 0 && barIndex - lastHeartbeatBar >= heartbeatGap
      && orders.length < MAX_ORDERS_PER_BAR) {
      let acted = false;
      // Prefer a small buy into a mild pullback.
      const pullbacks = tradable
        .filter((s) => stateOf(s).stage === 0)
        .filter((s) => {
          const dd = feats.get(s)?.drawdown24 ?? NaN;
          return Number.isFinite(dd) && dd <= -0.015 && dd >= -0.06;
        })
        .sort((a, b) => {
          const da = feats.get(a)?.drawdown24 ?? 0;
          const db = feats.get(b)?.drawdown24 ?? 0;
          return (da - db) || (a < b ? -1 : 1);
        });
      if (pullbacks.length > 0 && brakeScale > 0) {
        const sym = pullbacks[0];
        const f = feats.get(sym) as Features;
        if (addOrder(sym, "buy", 0.025 * equity)) {
          const st = stateOf(sym);
          st.stage = 2;
          st.refPrice = f.close;
          st.dipNotional = orders[orders.length - 1].notionalUsd;
          st.peakPrice = f.close;
          st.entryBar = barIndex;
          st.lastBuyBar = barIndex;
          st.lastBuyPrice = f.close;
          st.tpAtEntry = Math.min(params.takeProfit, 0.025);
          st.stopAtEntry = params.stopLoss;
          st.addStepAtEntry = 0.055;
          acted = true;
        }
      }
      if (!acted) {
        // Otherwise trim the largest core holding a little. The trim is
        // capped at half the holding and the threshold is low, so in a
        // perfectly flat market the heartbeat can keep rotating small
        // trims across names (then dust cleanup frees a name to rebuy)
        // instead of running out of things to do after buying every
        // symbol once. Each trim is about 1% of equity, so the cost of
        // meeting the activity floor stays a few USDC in total.
        const coreHeld = tradable
          .filter((s) => stateOf(s).stage === 1)
          .sort((a, b) => ((positionValue.get(b) ?? 0) - (positionValue.get(a) ?? 0))
            || (a < b ? -1 : 1));
        if (coreHeld.length > 0) {
          const largest = positionValue.get(coreHeld[0]) ?? 0;
          // Threshold just above the dust-cleanup level, so repeated
          // halving trims eventually free a name entirely and the
          // buy/trim cycle can continue indefinitely on long windows.
          if (largest > 0.0035 * equity) {
            acted = addOrder(coreHeld[0], "sell",
              Math.min(0.025 * equity, largest * 0.5));
          }
        }
      }
      if (!acted && brakeScale > 0) {
        // Last resort: small buy of the strongest flat name.
        const flat = tradable
          .filter((s) => stateOf(s).stage === 0)
          .sort((a, b) => {
            const ra = feats.get(a)?.ret6 ?? -Infinity;
            const rb = feats.get(b)?.ret6 ?? -Infinity;
            return (rb - ra) || (a < b ? -1 : 1);
          });
        if (flat.length > 0) {
          const sym = flat[0];
          const f = feats.get(sym) as Features;
          if (addOrder(sym, "buy", 0.02 * equity)) {
            const st = stateOf(sym);
            st.stage = 1;
            st.entryBar = barIndex;
            st.refPrice = f.close;
            st.lastBuyBar = barIndex;
            st.lastBuyPrice = f.close;
            acted = true;
          }
        }
      }
      if (!acted) {
        // Final fallback: trim the largest holding of any kind by about
        // 1% of equity. This keeps the activity floor reachable even
        // when every name is already held as a dip position and the
        // drawdown brake is blocking new buys.
        const held = tradable
          .filter((s) => (positionValue.get(s) ?? 0) > 0.0035 * equity)
          .sort((a, b) => ((positionValue.get(b) ?? 0) - (positionValue.get(a) ?? 0))
            || (a < b ? -1 : 1));
        if (held.length > 0) {
          const largest = positionValue.get(held[0]) ?? 0;
          acted = addOrder(held[0], "sell",
            Math.min(0.01 * equity, largest * 0.5));
        }
      }
      if (acted) lastHeartbeatBar = barIndex;
    }

    return orders;
  }

  // Roll back the optimistic state update for an order that did not
  // fill. The filled-trade pace count is corrected for every
  // rejection; stage is corrected where the rejection undoes a state
  // transition the strategy already made.
  function noteRejected(info: RejectedOrder): void {
    if (trades > 0) trades--;
    const st = states.get(info.symbol);
    if (!st) return;
    if (info.side === "buy") {
      if (st.lastBuyBar !== info.barIndex || st.stage === 0) return;
      if (st.stage >= 3) {
        // A rejected add tranche: step back one stage and remove the
        // phantom tranche from the dip reference price. lastBuyPrice
        // keeps the rejected add's price, so a retry still needs a
        // further drop from there.
        const spent = info.notionalUsd;
        if (st.dipNotional > spent && info.decisionClose > 0) {
          st.refPrice = (st.refPrice * st.dipNotional
            - info.decisionClose * spent) / (st.dipNotional - spent);
          st.dipNotional -= spent;
        }
        st.stage -= 1;
        st.lastBuyBar = info.barIndex - 3;
      } else {
        // A rejected first tranche (probe, core, heartbeat, momentum):
        // back to flat. If a holding actually exists (a core position
        // promoted to dip management), the next step's reconciliation
        // reclassifies it from the real account.
        st.stage = 0;
        st.dipNotional = 0;
      }
      return;
    }
    // Sell: only a rejected full exit needs repair, because the
    // strategy already marked the name flat and started a cooldown.
    // Partial trims leave the stage untouched and simply retry via
    // their own conditions on a later bar. Rejections that a retry
    // cannot fix (dust below the minimum, nothing held, end of data)
    // keep the flat marking; reconciliation reclassifies any real
    // remainder from the account.
    if (!info.fullSell || st.stage !== 0) return;
    if (info.reason === "below_min_notional"
      || info.reason === "insufficient_position"
      || info.reason === "not_in_universe"
      || info.reason === "after_end") return;
    st.stage = st.tpAtEntry > 0 ? 2 : 1;
    st.dipNotional = info.notionalUsd;
    st.cooldownUntil = -1;
  }

  return { step, tradesIssued: () => trades, noteRejected };
}

// ---------------------------------------------------------------------------
// Protocol adapter: agent-fun/bars-replay/v1 (NDJSON on stdin/stdout).
//
//   harness -> bot: one JSON object per line: hello, then batch per
//     bar, then done. Prices, quantities and quote amounts are scaled
//     integer strings (scales from hello); times are ms integers.
//   bot -> harness: exactly one reply line per batch, echoing its
//     seq, sent as soon as the batch is read (never waiting for EOF).
//     Buy orders carry notional_quote_units, sell orders carry qty;
//     both carry a deterministic client_id (never starting with the
//     reserved "_") and max_slippage_bps.
//
// Synchronization: every batch's account (cash, positions, equity) is
// authoritative and is what the strategy sees on the next step; fills
// are matched by client_id and a rejected fill rolls back the
// strategy's optimistic stage update via noteRejected. Orders are
// additionally clamped here to the hello caps (max open positions,
// max orders per bar, max weight), to real cash including the fee,
// to the real held quantity on sells, and to the minimum notional,
// so the adapter never knowingly sends an order the harness must
// reject. A sell for (nearly) the whole holding is sent as the full
// held quantity, leaving no dust remainder behind.
//
// Warmup: when hello carries warmup_bars, orders decided during the
// first that many batches are rejected by the harness (fill reason
// "warmup"), so those batches only build bar history: the strategy
// is not stepped, replies carry empty orders, and the strategy's
// bar index starts at 0 on the first tradable batch while its
// feature history already includes the warmup bars.
//
// Robustness: malformed lines, unknown message types, missing or
// invalid bars/fills/account fields never crash the bot; a batch
// that cannot be traded answers with empty orders and its seq. All
// state transitions are deterministic functions of the input lines.
// ---------------------------------------------------------------------------

type SymbolInfo = { symbol: string; priceScale: number; qtyScale: number };

type PendingOrder = {
  symbol: string;
  side: "buy" | "sell";
  barIndex: number;
  notionalUsd: number;
  decisionClose: number;
  fullSell: boolean;
};

type WireOrder =
  | {
    side: "buy";
    client_id: string;
    symbol: string;
    notional_quote_units: string;
    max_slippage_bps: number;
  }
  | {
    side: "sell";
    client_id: string;
    symbol: string;
    qty: string;
    max_slippage_bps: number;
  };

export type ProtocolBot = { handleLine: (line: string) => void };

// Base slippage cap sent with every order. The harness fills at the
// next bar's open with its fixed slippage plus pool-depth impact;
// 300bps leaves ample room for that on these liquid names while
// still refusing a fill whose impact would erase the trade's edge.
// A max_slippage rejection doubles the cap for that symbol and side
// (up to 2400bps) so an exit is not blocked forever by a thin pool.
const BASE_MAX_SLIPPAGE_BPS = 300;
const MAX_REPLY_BYTES = 65536;
const HISTORY_BARS_KEPT = 160; // features read at most the last 25 closes

function isRecord(x: unknown): x is Record<string, unknown> {
  return x !== null && typeof x === "object" && !Array.isArray(x);
}

function intInRange(x: unknown, lo: number, hi: number): number | null {
  return typeof x === "number" && Number.isSafeInteger(x) && x >= lo && x <= hi
    ? x
    : null;
}

// Scaled integer amounts arrive as decimal strings; accept plain
// non-negative integers too, reject everything else.
function parseUnits(x: unknown): bigint | null {
  if (typeof x === "string" && /^(0|[1-9][0-9]{0,39})$/.test(x)) return BigInt(x);
  if (typeof x === "number" && Number.isSafeInteger(x) && x >= 0) return BigInt(x);
  return null;
}

const POW10: bigint[] = [1n];
function pow10(n: number): bigint {
  while (POW10.length <= n) POW10.push(POW10[POW10.length - 1] * 10n);
  return POW10[n];
}

function unitsToNumber(units: bigint, scale: number): number {
  return Number(units) / 10 ** scale;
}

export function createProtocolBot(
  writeLine: (line: string) => void,
): ProtocolBot {
  const strategy = createStrategy(PARAM_SETS[SELECTED_PARAMS] as Params);

  let helloSeen = false;
  let dynamicSymbols = false; // hello carried no usable symbol list
  let doneSeen = false;
  const symbolInfo = new Map<string, SymbolInfo>();
  const history = new Map<string, Bar[]>();
  const latestClose = new Map<string, number>();
  const latestPriceUnits = new Map<string, bigint>();
  const latestBarT = new Map<string, number>();

  // Hello terms, with the competition's values as defaults so a
  // malformed hello still leaves a tradable, cap-respecting bot.
  let quoteScale = 6;
  let cashUnits = 0n;
  let equityUnits = 0n;
  const positionUnits = new Map<string, bigint>();
  const costUnits = new Map<string, bigint>();
  let maxOpenPositions = 10;
  let maxOrdersPerBar = 16;
  let maxWeightBps = 2500;
  let feeBps = 10;
  let minNotionalUnits = 1000000n; // 1 USDC at quote_scale 6
  let baseMaxSlippageBps = BASE_MAX_SLIPPAGE_BPS;
  let warmupBars = 0;

  let batchCount = 0;
  let lastSeq = -1;
  const pending = new Map<string, PendingOrder>();
  const slippageRejectStreak = new Map<string, number>();

  function reply(seq: number, orders: WireOrder[]): void {
    let line = JSON.stringify({ type: "reply", seq, orders });
    // Reply lines are pure ASCII, so length is the byte count.
    while (line.length > MAX_REPLY_BYTES && orders.length > 0) {
      orders.pop();
      line = JSON.stringify({ type: "reply", seq, orders });
    }
    writeLine(line);
  }

  function ensureSymbol(
    symbol: string,
    priceScale: number,
    qtyScale: number,
  ): SymbolInfo {
    let info = symbolInfo.get(symbol);
    if (!info) {
      info = { symbol, priceScale, qtyScale };
      symbolInfo.set(symbol, info);
      history.set(symbol, []);
      positionUnits.set(symbol, 0n);
      costUnits.set(symbol, 0n);
    }
    return info;
  }

  function handleHello(msg: Record<string, unknown>): void {
    if (helloSeen) return; // the first hello wins
    helloSeen = true;
    batchCount = 0; // a late hello restarts the warmup accounting
    if (Array.isArray(msg.symbols)) {
      for (const raw of msg.symbols) {
        if (!isRecord(raw)) continue;
        const symbol = raw.symbol;
        if (typeof symbol !== "string" || !/^[A-Z0-9]{1,20}$/.test(symbol)) {
          continue;
        }
        ensureSymbol(
          symbol,
          intInRange(raw.price_scale, 0, 12) ?? 6,
          intInRange(raw.qty_scale, 0, 12) ?? 6,
        );
      }
    }
    if (symbolInfo.size === 0) dynamicSymbols = true;
    if (isRecord(msg.capital)) {
      quoteScale = intInRange(msg.capital.quote_scale, 0, 12) ?? quoteScale;
      const units = parseUnits(msg.capital.quote_units);
      if (units !== null) {
        cashUnits = units;
        equityUnits = units;
      }
    }
    if (isRecord(msg.caps)) {
      maxOpenPositions = intInRange(msg.caps.max_open_positions, 1, 100000)
        ?? maxOpenPositions;
      maxOrdersPerBar = intInRange(msg.caps.max_orders_per_bar, 1, 100000)
        ?? maxOrdersPerBar;
      maxWeightBps = intInRange(msg.caps.max_weight_bps, 1, 10000)
        ?? maxWeightBps;
    }
    if (isRecord(msg.fees)) {
      feeBps = intInRange(msg.fees.fee_bps, 0, 10000) ?? feeBps;
      const minNotional = parseUnits(msg.fees.min_notional_quote_units);
      if (minNotional !== null) minNotionalUnits = minNotional;
      const slippageBps = intInRange(msg.fees.slippage_bps, 0, 9999);
      if (slippageBps !== null) {
        baseMaxSlippageBps = Math.min(
          10000,
          Math.max(BASE_MAX_SLIPPAGE_BPS, slippageBps + 100),
        );
      }
    }
    warmupBars = intInRange(msg.warmup_bars, 0, 100000) ?? 0;
  }

  // Append this batch's bars to per-symbol history. A bar with an
  // unknown symbol, an unparsable or zero close is skipped (the
  // symbol simply has no new bar); a repeated timestamp replaces the
  // earlier bar; out-of-order bars are kept sorted by time.
  function ingestBars(msg: Record<string, unknown>): void {
    if (!Array.isArray(msg.bars)) return;
    for (const raw of msg.bars) {
      if (!isRecord(raw)) continue;
      const symbol = raw.symbol;
      if (typeof symbol !== "string" || !/^[A-Z0-9]{1,20}$/.test(symbol)) {
        continue;
      }
      let info = symbolInfo.get(symbol);
      if (!info) {
        if (!dynamicSymbols) continue;
        info = ensureSymbol(symbol, 6, 6);
      }
      const closeUnits = parseUnits(raw.c);
      if (closeUnits === null || closeUnits <= 0n) continue;
      const close = unitsToNumber(closeUnits, info.priceScale);
      if (!isValidPrice(close)) continue;
      const priceOrClose = (x: unknown): number => {
        const units = parseUnits(x);
        if (units === null || units <= 0n) return close;
        const value = unitsToNumber(units, info.priceScale);
        return isValidPrice(value) ? value : close;
      };
      const volumeUnits = parseUnits(raw.v);
      const t = intInRange(raw.t, 0, Number.MAX_SAFE_INTEGER)
        ?? intInRange(msg.t, 0, Number.MAX_SAFE_INTEGER)
        ?? batchCount * 3600000;
      const bar: Bar = {
        symbol,
        t,
        open: priceOrClose(raw.o),
        high: Math.max(priceOrClose(raw.h), close),
        low: Math.min(priceOrClose(raw.l), close),
        close,
        volume: volumeUnits !== null
          ? unitsToNumber(volumeUnits, info.qtyScale)
          : 0,
      };
      const arr = history.get(symbol) as Bar[];
      let replaced = false;
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].t === t) {
          arr[i] = bar;
          replaced = true;
          break;
        }
        if (arr[i].t < t) break;
      }
      if (!replaced) {
        arr.push(bar);
        if (arr.length > 1 && arr[arr.length - 2].t > t) {
          arr.sort((a, b) => a.t - b.t);
        }
      }
      if (arr.length > HISTORY_BARS_KEPT) {
        arr.splice(0, arr.length - HISTORY_BARS_KEPT);
      }
      if (t >= (latestBarT.get(symbol) ?? -1)) {
        latestBarT.set(symbol, t);
        latestClose.set(symbol, close);
        latestPriceUnits.set(symbol, closeUnits);
      }
    }
  }

  // Match fills to pending orders by client_id. A rejected fill rolls
  // back the strategy's optimistic update; a filled order clears the
  // slippage-cap escalation for that symbol and side. Fills with an
  // unknown client_id (the harness's own flatten closes) need no
  // action: the account sync below already reflects them.
  function processFills(msg: Record<string, unknown>): unknown[] {
    if (!Array.isArray(msg.fills)) return [];
    for (const raw of msg.fills) {
      if (!isRecord(raw)) continue;
      const clientId = raw.client_id;
      if (typeof clientId !== "string") continue;
      const pend = pending.get(clientId);
      if (!pend) continue;
      pending.delete(clientId);
      const key = `${pend.symbol}:${pend.side}`;
      if (raw.status === "rejected") {
        const reason = typeof raw.reason === "string" ? raw.reason : undefined;
        if (reason === "max_slippage") {
          slippageRejectStreak.set(
            key,
            (slippageRejectStreak.get(key) ?? 0) + 1,
          );
        }
        strategy.noteRejected({ ...pend, reason });
      } else if (raw.status === "filled") {
        slippageRejectStreak.delete(key);
      }
    }
    return msg.fills;
  }

  // The batch account is authoritative: cash, positions and equity
  // replace whatever the adapter estimated. A symbol absent from the
  // positions list is flat. Returns false when the account is
  // missing or unparsable, leaving the estimate fallback to run.
  function syncAccount(msg: Record<string, unknown>): boolean {
    if (!isRecord(msg.account)) return false;
    const cash = parseUnits(msg.account.cash_quote_units);
    const equity = parseUnits(msg.account.equity_quote_units);
    if (cash === null || equity === null) return false;
    cashUnits = cash;
    equityUnits = equity;
    for (const symbol of symbolInfo.keys()) {
      positionUnits.set(symbol, 0n);
      costUnits.set(symbol, 0n);
    }
    if (Array.isArray(msg.account.positions)) {
      for (const raw of msg.account.positions) {
        if (!isRecord(raw)) continue;
        const symbol = raw.symbol;
        if (typeof symbol !== "string") continue;
        if (!symbolInfo.has(symbol)) {
          if (!dynamicSymbols) continue;
          ensureSymbol(symbol, 6, 6);
        }
        const qty = parseUnits(raw.qty);
        if (qty === null) continue;
        positionUnits.set(symbol, qty);
        costUnits.set(symbol, parseUnits(raw.cost_quote_units) ?? 0n);
      }
    }
    return true;
  }

  // Fallback when a batch carries no usable account: fold its fills
  // into the running estimate so trading can continue on roughly
  // right cash and holdings instead of stale ones.
  function estimateFromFills(fills: unknown[]): void {
    for (const raw of fills) {
      if (!isRecord(raw) || raw.status !== "filled") continue;
      const symbol = raw.symbol;
      if (typeof symbol !== "string" || !symbolInfo.has(symbol)) continue;
      const notional = parseUnits(raw.notional_quote_units) ?? 0n;
      const fee = parseUnits(raw.fee_quote_units) ?? 0n;
      const qty = parseUnits(raw.qty) ?? 0n;
      const held = positionUnits.get(symbol) ?? 0n;
      if (raw.side === "buy") {
        cashUnits -= notional + fee;
        positionUnits.set(symbol, held + qty);
      } else if (raw.side === "sell") {
        cashUnits += notional - fee;
        positionUnits.set(symbol, held > qty ? held - qty : 0n);
      }
    }
    if (cashUnits < 0n) cashUnits = 0n;
    let equity = cashUnits;
    for (const [symbol, info] of symbolInfo) {
      const qty = positionUnits.get(symbol) ?? 0n;
      const priceUnits = latestPriceUnits.get(symbol);
      if (qty > 0n && priceUnits !== undefined) {
        equity += qty * priceUnits * pow10(quoteScale)
          / pow10(info.qtyScale + info.priceScale);
      }
    }
    equityUnits = equity;
  }

  function positionValueUsd(symbol: string): number {
    const info = symbolInfo.get(symbol);
    const qty = positionUnits.get(symbol) ?? 0n;
    if (!info || qty <= 0n) return 0;
    const close = latestClose.get(symbol);
    if (close !== undefined && isValidPrice(close)) {
      return unitsToNumber(qty, info.qtyScale) * close;
    }
    return unitsToNumber(costUnits.get(symbol) ?? 0n, quoteScale);
  }

  function maxSlippageFor(symbol: string, side: "buy" | "sell"): number {
    const streak = slippageRejectStreak.get(`${symbol}:${side}`) ?? 0;
    return Math.min(10000, baseMaxSlippageBps * 2 ** Math.min(streak, 3));
  }

  // Convert strategy orders (quote amounts at the decision close) to
  // wire orders, enforcing the hello caps against the real account.
  // An order dropped here is reported to the strategy exactly like a
  // harness rejection, so its optimistic stage update is rolled back.
  // Sell proceeds are not credited toward same-bar buys, and a full
  // sell in the same reply does not free an open-position slot: the
  // harness's intra-bar processing order is not assumed.
  function convertOrders(
    orders: Order[],
    seq: number,
    barIndex: number,
  ): WireOrder[] {
    const wire: WireOrder[] = [];
    const equityUsd = equityUnits > 0n
      ? unitsToNumber(equityUnits, quoteScale)
      : unitsToNumber(cashUnits, quoteScale);
    let remainingCashUnits = cashUnits;
    const buysBySymbolUsd = new Map<string, number>();
    const soldUnitsBySymbol = new Map<string, bigint>();
    const newSymbols = new Set<string>();
    let openCount = 0;
    for (const qty of positionUnits.values()) if (qty > 0n) openCount++;

    for (const order of orders) {
      const symbol = order.symbol;
      const info = symbolInfo.get(symbol);
      const close = latestClose.get(symbol);
      const heldUnits = positionUnits.get(symbol) ?? 0n;
      const availableUnits = heldUnits - (soldUnitsBySymbol.get(symbol) ?? 0n);
      const remainingValueUsd = heldUnits > 0n && availableUnits > 0n
        ? positionValueUsd(symbol) * Number(availableUnits) / Number(heldUnits)
        : 0;
      const fullSell = order.side === "sell" && remainingValueUsd > 0
        && order.notionalUsd >= 0.99 * remainingValueUsd;
      const drop = (reason: string): void => {
        strategy.noteRejected({
          symbol,
          side: order.side,
          barIndex,
          notionalUsd: order.notionalUsd,
          decisionClose: close ?? 0,
          fullSell,
          reason,
        });
      };
      if (!info || close === undefined || !isValidPrice(close)
        || !Number.isFinite(order.notionalUsd) || order.notionalUsd <= 0) {
        drop("no_bar");
        continue;
      }
      if (wire.length >= maxOrdersPerBar) {
        drop("max_orders_per_bar");
        continue;
      }
      const clientId = `o${batchCount}-${seq}-${wire.length}`;

      if (order.side === "buy") {
        if (heldUnits === 0n && !newSymbols.has(symbol)
          && openCount + newSymbols.size >= maxOpenPositions) {
          drop("max_open_positions");
          continue;
        }
        // Weight room at the decision close, with a 3% buffer under
        // the cap for the move to the fill bar's open.
        const weightRoomUsd = equityUsd * (maxWeightBps / 10000) * 0.97
          - positionValueUsd(symbol)
          - (buysBySymbolUsd.get(symbol) ?? 0);
        const cashRoomUsd = unitsToNumber(remainingCashUnits, quoteScale)
          / (1 + feeBps / 10000) * 0.995;
        const notionalUsd = Math.min(
          order.notionalUsd,
          weightRoomUsd,
          cashRoomUsd,
        );
        let notionalUnits = notionalUsd > 0
          ? BigInt(Math.floor(notionalUsd * 10 ** quoteScale))
          : 0n;
        const feeFor = (units: bigint): bigint =>
          (units * BigInt(feeBps) + 9999n) / 10000n;
        if (notionalUnits + feeFor(notionalUnits) > remainingCashUnits) {
          notionalUnits = remainingCashUnits * 10000n
            / (10000n + BigInt(feeBps));
        }
        if (notionalUnits < minNotionalUnits) {
          drop(weightRoomUsd < order.notionalUsd
            ? "max_weight"
            : "below_min_notional");
          continue;
        }
        remainingCashUnits -= notionalUnits + feeFor(notionalUnits);
        buysBySymbolUsd.set(
          symbol,
          (buysBySymbolUsd.get(symbol) ?? 0)
            + unitsToNumber(notionalUnits, quoteScale),
        );
        if (heldUnits === 0n) newSymbols.add(symbol);
        wire.push({
          side: "buy",
          client_id: clientId,
          symbol,
          notional_quote_units: notionalUnits.toString(),
          max_slippage_bps: maxSlippageFor(symbol, "buy"),
        });
        pending.set(clientId, {
          symbol,
          side: "buy",
          barIndex,
          notionalUsd: unitsToNumber(notionalUnits, quoteScale),
          decisionClose: close,
          fullSell: false,
        });
      } else {
        const priceUnits = latestPriceUnits.get(symbol);
        if (availableUnits <= 0n) {
          drop("insufficient_position");
          continue;
        }
        if (priceUnits === undefined || priceUnits <= 0n) {
          drop("no_bar");
          continue;
        }
        // Quantity from the quote amount at the decision close, in
        // exact scaled-integer arithmetic, floored and capped at the
        // real holding minus sells already in this reply. A full
        // exit sells the entire remaining quantity.
        const qtyForNotional = (notionalUnits: bigint): bigint =>
          notionalUnits * pow10(info.qtyScale + info.priceScale)
          / (priceUnits * pow10(quoteScale));
        const estimatedNotional = (qtyUnits: bigint): bigint =>
          qtyUnits * priceUnits * pow10(quoteScale)
          / pow10(info.qtyScale + info.priceScale);
        let qtyUnits = fullSell
          ? availableUnits
          : qtyForNotional(
            BigInt(Math.floor(order.notionalUsd * 10 ** quoteScale)),
          );
        if (qtyUnits > availableUnits) qtyUnits = availableUnits;
        // Keep the estimated notional a little above the minimum so
        // a small adverse move to the fill open does not turn the
        // order into a below_min_notional rejection.
        let targetUnits = minNotionalUnits * 102n / 100n;
        if (targetUnits < minNotionalUnits) targetUnits = minNotionalUnits;
        if (estimatedNotional(qtyUnits) < targetUnits) {
          const numerator = targetUnits
            * pow10(info.qtyScale + info.priceScale);
          const denominator = priceUnits * pow10(quoteScale);
          const needed = (numerator + denominator - 1n) / denominator;
          if (needed > qtyUnits) {
            qtyUnits = needed > availableUnits ? availableUnits : needed;
          }
        }
        const estimatedUnits = estimatedNotional(qtyUnits);
        if (qtyUnits <= 0n || estimatedUnits < minNotionalUnits) {
          drop("below_min_notional");
          continue;
        }
        soldUnitsBySymbol.set(
          symbol,
          (soldUnitsBySymbol.get(symbol) ?? 0n) + qtyUnits,
        );
        wire.push({
          side: "sell",
          client_id: clientId,
          symbol,
          qty: qtyUnits.toString(),
          max_slippage_bps: maxSlippageFor(symbol, "sell"),
        });
        pending.set(clientId, {
          symbol,
          side: "sell",
          barIndex,
          notionalUsd: unitsToNumber(estimatedUnits, quoteScale),
          decisionClose: close,
          fullSell,
        });
      }
    }
    return wire;
  }

  function handleBatch(msg: Record<string, unknown>): void {
    const seq = intInRange(msg.seq, 0, Number.MAX_SAFE_INTEGER) ?? lastSeq + 1;
    if (seq > lastSeq) lastSeq = seq;
    if (doneSeen || !helloSeen) {
      batchCount++;
      reply(seq, []);
      return;
    }
    ingestBars(msg);
    const fills = processFills(msg);
    if (!syncAccount(msg)) estimateFromFills(fills);
    // Trading bar index: warmup batches build history only and do
    // not step the strategy, so its pace, cooldowns and holding
    // clocks all start on the first tradable batch.
    const barIndex = batchCount - warmupBars;
    batchCount++;
    if (barIndex < 0 || symbolInfo.size === 0) {
      reply(seq, []);
      return;
    }
    const barsBySymbol = new Map<string, Bar[]>();
    const positions = new Map<string, number>();
    for (const [symbol, info] of symbolInfo) {
      barsBySymbol.set(symbol, history.get(symbol) ?? []);
      positions.set(
        symbol,
        unitsToNumber(positionUnits.get(symbol) ?? 0n, info.qtyScale),
      );
    }
    let orders: Order[] = [];
    try {
      orders = strategy.step({
        barsBySymbol,
        cash: unitsToNumber(cashUnits, quoteScale),
        positions,
        barIndex,
      });
    } catch {
      orders = []; // a strategy fault must not silence the reply
    }
    let wire: WireOrder[] = [];
    try {
      wire = convertOrders(orders, seq, barIndex);
    } catch {
      wire = [];
    }
    reply(seq, wire);
  }

  function handleLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed === "") return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      lastSeq += 1;
      reply(lastSeq, []);
      return;
    }
    if (!isRecord(msg)) {
      lastSeq += 1;
      reply(lastSeq, []);
      return;
    }
    if (msg.type === "hello") {
      handleHello(msg);
      return;
    }
    if (msg.type === "batch") {
      handleBatch(msg);
      return;
    }
    if (msg.type === "done") {
      doneSeen = true;
      const seq = intInRange(msg.seq, 0, Number.MAX_SAFE_INTEGER);
      if (seq !== null && seq > lastSeq) lastSeq = seq;
      return;
    }
    // Unknown message type: answer with empty orders rather than
    // desynchronizing the reply stream.
    const seq = intInRange(msg.seq, 0, Number.MAX_SAFE_INTEGER) ?? lastSeq + 1;
    if (seq > lastSeq) lastSeq = seq;
    reply(seq, []);
  }

  return { handleLine };
}

// Live entry point: line-buffered stdin, one reply written per batch
// as soon as its line arrives. Importing this module (the local
// simulator does) starts nothing.
const entryName = (process.argv[1] ?? "").split("/").pop() ?? "";
if (entryName === "main.ts" || entryName === "main.js") {
  const bot = createProtocolBot((line) => {
    process.stdout.write(line + "\n");
  });
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      bot.handleLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
    }
    // Harness lines are at most 1MiB; drop an oversized partial line
    // instead of buffering without bound.
    if (buffer.length > 2097152) buffer = "";
  });
  process.stdin.on("end", () => {
    if (buffer.trim() !== "") bot.handleLine(buffer);
    buffer = "";
  });
}
