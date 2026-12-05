// BTC Ledger Strategy — Iteration 5 (Full-Sigma Entry Gates + Downside-Vol Sizing + 48-Bar Trend & DD Control)
// Protocol: agent-fun/btc-ledger/v1 (lockstep newline-delimited JSON on stdin/stdout).
// Runtime: Node 22+ erasable TypeScript, zero dependencies, deterministic.

const PBTC_PER_BTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_BPS = 30n;
const BPS = 10_000n;
const STEP_MS = 15 * 60_000;
const MIN_PCT = 20;
const MAX_PCT = 100;

const HOLD = { action: 'hold' } as const;

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

interface PendingOrder {
  side: 'buy' | 'sell';
  amount: bigint;
  t: number;
}

interface AssetState {
  name: string;
  qty: bigint;
  latestClose: bigint;
  pending: PendingOrder | null;
  closes: number[];
  logRets: number[];
  emaFast: number;     // 8-bar (2h)
  emaMid: number;      // 20-bar (5h)
  emaSlow: number;     // 40-bar (10h)
  emaMidHist: number[];
  emaSlowHist: number[];
  sigma: number;       // rolling 24-bar realized 15m stdev (used for statistical z-gates)
  sigmaDown: number;   // rolling 24-bar downside semideviation (used for position sizing)
  ret1: number;
  ret2: number;
  ret8: number;
  ret12: number;
  ret32: number;
  ret48: number;
  er12: number;
  er32: number;
  er48: number;
  entryPrice: number;
  peakPrice: number;
  barsHeld: number;
  cooldownUntilStep: number;
}

const assets = new Map<string, AssetState>();
let btcBalance = PBTC_PER_BTC;
let confirmedTrades = 0;
let firstStepT: number | null = null;
let currentStepT: number | null = null;
let stepIndex = 0;
let peakEquity = PBTC_PER_BTC;
let consecutiveLosses = 0;
let complianceOrderPlaced = false;

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(x: bigint): bigint {
  return (x * (BPS - FEE_BPS)) / BPS;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function getOrCreate(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      name,
      qty: 0n,
      latestClose: 0n,
      pending: null,
      closes: [],
      logRets: [],
      emaFast: 0,
      emaMid: 0,
      emaSlow: 0,
      emaMidHist: [],
      emaSlowHist: [],
      sigma: 0.0035,
      sigmaDown: 0.0035,
      ret1: 0,
      ret2: 0,
      ret8: 0,
      ret12: 0,
      ret32: 0,
      ret48: 0,
      er12: 0,
      er32: 0,
      er48: 0,
      entryPrice: 0,
      peakPrice: 0,
      barsHeld: 0,
      cooldownUntilStep: 0,
    };
    assets.set(name, s);
  }
  return s;
}

function expireMissedPending(t: number): void {
  for (const s of assets.values()) {
    if (s.pending !== null && t > s.pending.t + STEP_MS) {
      s.pending = null;
    }
  }
}

function settleAssetPending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  if (p === null) return;
  if (t === p.t + STEP_MS) {
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
      if (q > 0n) {
        btcBalance -= p.amount;
        s.qty += q;
        confirmedTrades += 1;
        const fillPrice = Number(open);
        if (s.entryPrice === 0) {
          s.entryPrice = fillPrice;
          s.peakPrice = fillPrice;
          s.barsHeld = 0;
        } else {
          s.entryPrice = fillPrice;
          if (fillPrice > s.peakPrice) s.peakPrice = fillPrice;
        }
      }
    } else {
      const gross = valueOf(p.amount, open);
      const proceeds = afterFee(gross);
      btcBalance += proceeds;
      s.qty -= p.amount;
      confirmedTrades += 1;
      const fillPrice = Number(open);
      if (s.entryPrice > 0) {
        const netRet = (fillPrice / s.entryPrice) * 0.994009 - 1;
        if (netRet < 0) {
          consecutiveLosses += 1;
        } else {
          consecutiveLosses = 0;
        }
      }
      if (s.qty === 0n) {
        s.entryPrice = 0;
        s.peakPrice = 0;
        s.barsHeld = 0;
      }
    }
    s.pending = null;
  } else if (t > p.t + STEP_MS) {
    s.pending = null;
  }
}

function computeEquity(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) {
      e += valueOf(s.qty, s.latestClose);
    }
  }
  return e;
}

function reservedBuyBtc(t: number): bigint {
  let sum = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') {
      if (s.pending.t === t || s.pending.t + STEP_MS === t) {
        sum += s.pending.amount;
      }
    }
  }
  return sum;
}

function anyPendingBuy(t: number): boolean {
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') {
      if (s.pending.t === t || s.pending.t + STEP_MS === t) return true;
    }
  }
  return false;
}

function currentInvestedFraction(t: number): number {
  const eq = computeEquity();
  if (eq <= 0n) return 0;
  const avail = btcBalance - reservedBuyBtc(t);
  const invested = eq - avail;
  return clamp(Number(invested) / Number(eq), 0, 1);
}

function tryPlaceBuy(s: AssetState, t: number, pct: number, maxTotalInvested: number): Decision {
  const eq = computeEquity();
  const avail = btcBalance - reservedBuyBtc(t);
  if (avail <= 0n || eq <= 0n) return HOLD;
  const curInv = currentInvestedFraction(t);
  const roomPct = Math.floor((maxTotalInvested - curInv) * 100);
  if (roomPct < MIN_PCT) return HOLD;
  const maxAffordablePct = Number((avail * 100n) / eq);
  const finalPct = Math.min(Math.floor(pct), roomPct, maxAffordablePct, MAX_PCT);
  if (finalPct < MIN_PCT) return HOLD;
  const spend = (eq * BigInt(finalPct)) / 100n;
  if (spend <= 0n || spend > avail) return HOLD;
  s.pending = { side: 'buy', amount: spend, t };
  return { action: 'buy', pct: finalPct };
}

function tryPlaceSellAll(s: AssetState, t: number, latestClose: bigint): Decision {
  if (s.qty <= 0n) return HOLD;
  const eq = computeEquity();
  const q = (eq * QTY_PER_UNIT) / latestClose;
  if (q === 0n) return HOLD;
  const sellQty = q >= s.qty ? s.qty : q;
  s.pending = { side: 'sell', amount: sellQty, t };
  return { action: 'sell', pct: 100 };
}

function computeEfficiencyRatio(closes: number[], window: number): number {
  const n = closes.length;
  if (n <= window) return 0;
  const net = Math.abs(closes[n - 1]! - closes[n - 1 - window]!);
  let path = 0;
  for (let i = n - window; i < n; i++) {
    path += Math.abs(closes[i]! - closes[i - 1]!);
  }
  return path > 0 ? net / path : 0;
}

function computeVolStats(logRets: number[], window: number): { sigma: number; sigmaDown: number } {
  const n = logRets.length;
  if (n < 6) return { sigma: 0.0035, sigmaDown: 0.0035 };
  const start = Math.max(0, n - window);
  const count = n - start;
  let sum = 0;
  let downSq = 0;
  for (let i = start; i < n; i++) {
    const r = logRets[i]!;
    sum += r;
    if (r < 0) downSq += r * r;
  }
  const mean = sum / count;
  let sq = 0;
  for (let i = start; i < n; i++) {
    const d = logRets[i]! - mean;
    sq += d * d;
  }
  const stdev = Math.sqrt(sq / Math.max(1, count - 1));
  const downDev = Math.sqrt((2 * downSq) / count);
  return {
    sigma: clamp(stdev, 0.0020, 0.025),
    sigmaDown: clamp(downDev, 0.0020, 0.025),
  };
}

function maxPriorClose(closes: number[], lookback: number): number {
  const n = closes.length;
  const start = Math.max(0, n - 1 - lookback);
  let hi = 0;
  for (let i = start; i < n - 1; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

function computeFastBreadth(): number {
  let count = 0;
  for (const a of assets.values()) {
    const n = a.closes.length;
    if (n >= 16 && a.ret12 >= 0.011 && a.er12 >= 0.35 && a.closes[n - 1]! > a.emaMid) {
      count += 1;
    }
  }
  return count;
}

function computeStructuralBreadth(): number {
  let count = 0;
  for (const a of assets.values()) {
    const n = a.closes.length;
    if (n >= 32 && a.ret32 >= 0.012 && a.closes[n - 1]! > a.emaSlow && a.emaFast > a.emaSlow) {
      count += 1;
    }
  }
  return count;
}

function decide(line: string): Decision {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return HOLD;
    raw = parsed as Record<string, unknown>;
  } catch {
    return HOLD;
  }

  const { asset, t, open, high, low, close } = raw;
  if (
    typeof asset !== 'string' ||
    typeof t !== 'number' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(high) ||
    !/^[0-9]{1,20}$/.test(low) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }

  if (firstStepT === null) firstStepT = t;
  if (currentStepT === null || t !== currentStepT) {
    expireMissedPending(t);
    currentStepT = t;
    stepIndex = Math.round((t - firstStepT) / STEP_MS);
  }

  const oBig = BigInt(open);
  const hBig = BigInt(high);
  const lBig = BigInt(low);
  const cBig = BigInt(close);
  if (oBig <= 0n || cBig <= 0n) return HOLD;

  const s = getOrCreate(asset);
  settleAssetPending(s, t, oBig);
  s.latestClose = cBig;

  const eqNow = computeEquity();
  if (eqNow > peakEquity) peakEquity = eqNow;
  const portDD = peakEquity > 0n ? 1 - Number(eqNow) / Number(peakEquity) : 0;

  const oNum = Number(oBig);
  const hNum = Number(hBig);
  const lNum = Number(lBig);
  const cNum = Number(cBig);

  if (s.closes.length > 0) {
    const prev = s.closes[s.closes.length - 1]!;
    s.logRets.push(Math.log(cNum / prev));
  }
  s.closes.push(cNum);
  const intrabarRange = (hNum - lNum) / cNum;

  const n = s.closes.length;
  const aFast = 2 / (8 + 1);
  const aMid = 2 / (20 + 1);
  const aSlow = 2 / (40 + 1);
  if (n === 1) {
    s.emaFast = cNum;
    s.emaMid = cNum;
    s.emaSlow = cNum;
  } else {
    s.emaFast = aFast * cNum + (1 - aFast) * s.emaFast;
    s.emaMid = aMid * cNum + (1 - aMid) * s.emaMid;
    s.emaSlow = aSlow * cNum + (1 - aSlow) * s.emaSlow;
  }
  s.emaMidHist.push(s.emaMid);
  s.emaSlowHist.push(s.emaSlow);

  const vol = computeVolStats(s.logRets, 24);
  s.sigma = vol.sigma;
  s.sigmaDown = vol.sigmaDown;
  s.ret1 = n > 1 ? Math.log(cNum / s.closes[n - 2]!) : 0;
  s.ret2 = n > 2 ? Math.log(cNum / s.closes[n - 3]!) : 0;
  s.ret8 = n > 8 ? Math.log(cNum / s.closes[n - 9]!) : 0;
  s.ret12 = n > 12 ? Math.log(cNum / s.closes[n - 13]!) : 0;
  s.ret32 = n > 32 ? Math.log(cNum / s.closes[n - 33]!) : 0;
  s.ret48 = n > 48 ? Math.log(cNum / s.closes[n - 49]!) : 0;
  s.er12 = computeEfficiencyRatio(s.closes, 12);
  s.er32 = computeEfficiencyRatio(s.closes, 32);
  s.er48 = computeEfficiencyRatio(s.closes, 48);

  // Never emit orders on step 287 (final step of a 288-step window; engine auto-closes at close).
  if (stepIndex >= 287) return HOLD;

  // --- EXIT MANAGEMENT FOR HELD POSITIONS ---
  if (s.qty > 0n) {
    s.barsHeld += 1;
    if (cNum > s.peakPrice) s.peakPrice = cNum;
    const pnl = s.entryPrice > 0 ? cNum / s.entryPrice - 1 : 0;
    const peakPnl = s.entryPrice > 0 ? s.peakPrice / s.entryPrice - 1 : 0;
    const ddFromPeak = s.peakPrice > 0 ? 1 - cNum / s.peakPrice : 0;

    // 1) Flash-crash / sudden shock exit
    const shockDrop1 = s.ret1 <= -Math.max(0.019, 3.6 * s.sigma);
    const shockDrop2 = s.ret2 <= -Math.max(0.026, 4.4 * s.sigma);
    if (shockDrop1 || shockDrop2) {
      s.cooldownUntilStep = stepIndex + 12;
      return tryPlaceSellAll(s, t, cBig);
    }

    // 2) Portfolio-level emergency drawdown guard on losing positions
    if (portDD >= 0.021 && pnl < -0.004) {
      s.cooldownUntilStep = stepIndex + 16;
      return tryPlaceSellAll(s, t, cBig);
    }

    // 3) Trend-preserving conditional profit-ratcheting trailing stop:
    //    Give intact trends (close >= emaMid) wide room; tighten only when trend rolls over (close < emaMid).
    const trendRollingOver = cNum < s.emaMid && s.ret8 < -0.003;
    let trailStop = clamp(5.6 * s.sigma, 0.023, 0.040);
    const hardStop = clamp(4.0 * s.sigma, 0.015, 0.026);
    let breakevenFloor = false;

    if (peakPnl >= 0.055 && trendRollingOver) {
      trailStop = clamp(3.6 * s.sigma, 0.017, 0.026);
      breakevenFloor = true;
    } else if (peakPnl >= 0.030 && trendRollingOver) {
      trailStop = clamp(4.2 * s.sigma, 0.019, 0.029);
      breakevenFloor = true;
    }

    if (pnl <= -hardStop || ddFromPeak >= trailStop || (breakevenFloor && pnl <= 0.003)) {
      s.cooldownUntilStep = stepIndex + (pnl < 0.006 ? 12 : 6);
      return tryPlaceSellAll(s, t, cBig);
    }

    // 4) Structural trend breakdown
    if (
      s.barsHeld >= 6 &&
      ((s.emaFast < s.emaSlow && cNum < s.emaSlow) ||
        (s.emaFast < s.emaMid && cNum < s.emaMid * 0.993 && s.ret8 < -0.010))
    ) {
      s.cooldownUntilStep = stepIndex + (pnl < 0.006 ? 10 : 6);
      return tryPlaceSellAll(s, t, cBig);
    }

    return HOLD;
  }

  // --- LATE-WINDOW COMPLIANCE SAFEGUARD ---
  // Guarantee >= 1 filled trade on 288-step window even in monotonic bear/flat-chop regimes.
  if (stepIndex >= 285 && confirmedTrades === 0 && !complianceOrderPlaced && !anyPendingBuy(t)) {
    let calmest = s;
    for (const a of assets.values()) {
      if (a.sigmaDown < calmest.sigmaDown) calmest = a;
    }
    if (s.name === calmest.name || stepIndex >= 286) {
      const dec = tryPlaceBuy(s, t, MIN_PCT, 1.0);
      if (dec.action === 'buy') {
        complianceOrderPlaced = true;
        return dec;
      }
    }
    return HOLD;
  }

  // No new speculative entries in final 6 bars (90m) — insufficient time to clear 60 bps round-trip fee
  if (stepIndex >= 282) return HOLD;

  // Hard portfolio drawdown circuit breaker: halt new risk after 2.0% DD
  if (portDD >= 0.020) return HOLD;

  // Respect cooldown and minimum warmup
  if (n < 24 || stepIndex < s.cooldownUntilStep) return HOLD;

  // Intrabar shock / exhaustion-wick / extreme blow-off veto
  const shockRange = intrabarRange > Math.max(0.042, 8.5 * s.sigma);
  const upperWickRatio = hNum > lNum ? (hNum - cNum) / (hNum - lNum) : 0;
  if (shockRange || upperWickRatio > 0.62 || cNum < oNum * 0.995) return HOLD;

  // Adaptive stringency & sizing throttle based on live drawdown and loss streak
  let zPenalty = 0;
  let sizeThrottle = 1.0;
  if (consecutiveLosses >= 2 || portDD >= 0.012) {
    zPenalty = 0.65;
    sizeThrottle = 0.55;
  } else if (consecutiveLosses >= 1 || portDD >= 0.006) {
    zPenalty = 0.30;
    sizeThrottle = 0.75;
  }

  const fastBreadth = computeFastBreadth();
  const structBreadth = computeStructuralBreadth();
  const prevHigh32 = maxPriorClose(s.closes, 32);
  const midRising = s.emaMidHist.length >= 5 && s.emaMid > s.emaMidHist[s.emaMidHist.length - 5]!;
  const slowRising = s.emaSlowHist.length >= 6 && s.emaSlow > s.emaSlowHist[s.emaSlowHist.length - 6]!;

  // Strict full-sigma statistical z-scores for entry gating (preserves chop immunity)
  const z12 = s.ret12 / (s.sigma * Math.sqrt(12));
  const z32 = s.ret32 / (s.sigma * Math.sqrt(32));
  const z48 = s.ret48 / (s.sigma * Math.sqrt(48));
  const z8 = s.ret8 / (s.sigma * Math.sqrt(8));

  // PATH 1: Structural 8h trend (32-bar)
  const structural32 =
    n >= 34 &&
    cNum > s.emaFast &&
    s.emaFast > s.emaMid &&
    s.emaMid > s.emaSlow &&
    midRising &&
    slowRising &&
    cNum >= prevHigh32 * 0.996 &&
    s.ret32 >= (structBreadth >= 2 ? 0.020 : 0.028) &&
    z32 >= (structBreadth >= 2 ? 1.85 : 2.35) + zPenalty &&
    s.er32 >= (structBreadth >= 2 ? 0.28 : 0.36) &&
    s.ret8 >= 0.003 &&
    z8 >= 0.5;

  // PATH 2: Steady 12h grinding bull trend (48-bar, catches smooth rallies that never spike hard over 4h)
  const steady48 =
    n >= 50 &&
    structBreadth >= 2 &&
    cNum > s.emaFast &&
    s.emaFast > s.emaMid &&
    s.emaMid > s.emaSlow &&
    midRising &&
    slowRising &&
    s.ret48 >= 0.028 &&
    z48 >= 1.90 + zPenalty &&
    s.er48 >= 0.24 &&
    s.ret12 >= 0.006 &&
    cNum <= s.emaFast * (1 + 2.8 * s.sigma);

  // PATH 3: High-velocity cross-market breakout (requires breadth >= 2 to prevent single-asset chop)
  const fastBreakout =
    fastBreadth >= 2 &&
    cNum > s.emaFast &&
    s.emaFast > s.emaMid &&
    midRising &&
    cNum >= prevHigh32 * 0.998 &&
    s.ret12 >= 0.015 &&
    z12 >= 1.75 + zPenalty &&
    s.er12 >= 0.42 &&
    s.ret8 >= 0.008;

  if (structural32 || steady48 || fastBreakout) {
    const broadConfirmed = structBreadth >= 2 || fastBreadth >= 2;
    const baseTarget = broadConfirmed ? 0.46 : 0.32;
    const maxTotalInvested = broadConfirmed ? 0.94 : 0.46;
    // Downside-volatility targeted sizing: smooth upside breakouts retain full allocation; high downside vol shrinks
    const sizingVol = Math.max(s.sigmaDown, 0.72 * s.sigma);
    const volScale = clamp(0.0033 / sizingVol, 0.58, 1.25);
    const pct = Math.round(clamp(baseTarget * volScale * sizeThrottle * 100, MIN_PCT, 58));
    return tryPlaceBuy(s, t, pct, maxTotalInvested);
  }

  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const out = `${JSON.stringify(decide(line))}\n`;
  if (!process.stdout.write(out)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
