// BTC Ledger Strategy — Iteration 2 (Volatility-Normalized Regime, Efficiency Ratio, Cross-Asset Breadth)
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
  ranges: number[];
  emaFast: number;
  emaSlow: number;
  emaSlowHistory: number[];
  sigma: number;
  ret16: number;
  ret8: number;
  er16: number;
  er8: number;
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
      ranges: [],
      emaFast: 0,
      emaSlow: 0,
      emaSlowHistory: [],
      sigma: 0.0035,
      ret16: 0,
      ret8: 0,
      er16: 0,
      er8: 0,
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

function tryPlaceBuy(s: AssetState, t: number, pct: number): Decision {
  const clamped = Math.max(MIN_PCT, Math.min(MAX_PCT, Math.floor(pct)));
  const eq = computeEquity();
  const avail = btcBalance - reservedBuyBtc(t);
  if (avail <= 0n || eq <= 0n) return HOLD;
  const maxAffordablePct = Number((avail * 100n) / eq);
  const finalPct = Math.min(clamped, maxAffordablePct);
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

function computeSigma(logRets: number[], window: number): number {
  const n = logRets.length;
  if (n < 6) return 0.0035;
  const start = Math.max(0, n - window);
  const count = n - start;
  let sum = 0;
  for (let i = start; i < n; i++) sum += logRets[i]!;
  const mean = sum / count;
  let sq = 0;
  for (let i = start; i < n; i++) {
    const d = logRets[i]! - mean;
    sq += d * d;
  }
  const stdev = Math.sqrt(sq / Math.max(1, count - 1));
  return clamp(stdev, 0.0020, 0.025);
}

function computeBreadth(): number {
  let bullish = 0;
  for (const s of assets.values()) {
    if (s.closes.length >= 16 && s.ret16 > 0.008 && s.closes[s.closes.length - 1]! > s.emaSlow) {
      bullish += 1;
    }
  }
  return bullish;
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
  s.ranges.push(intrabarRange);

  const n = s.closes.length;
  const alphaFast = 2 / (8 + 1);
  const alphaSlow = 2 / (24 + 1);
  if (n === 1) {
    s.emaFast = cNum;
    s.emaSlow = cNum;
  } else {
    s.emaFast = alphaFast * cNum + (1 - alphaFast) * s.emaFast;
    s.emaSlow = alphaSlow * cNum + (1 - alphaSlow) * s.emaSlow;
  }
  s.emaSlowHistory.push(s.emaSlow);

  s.sigma = computeSigma(s.logRets, 24);
  s.ret16 = n > 16 ? Math.log(cNum / s.closes[n - 17]!) : 0;
  s.ret8 = n > 8 ? Math.log(cNum / s.closes[n - 9]!) : 0;
  s.er16 = computeEfficiencyRatio(s.closes, 16);
  s.er8 = computeEfficiencyRatio(s.closes, 8);

  // Position management if currently holding this asset
  if (s.qty > 0n) {
    s.barsHeld += 1;
    if (cNum > s.peakPrice) s.peakPrice = cNum;
    const pnl = s.entryPrice > 0 ? cNum / s.entryPrice - 1 : 0;
    const ddFromPeak = s.peakPrice > 0 ? 1 - cNum / s.peakPrice : 0;

    // Volatility-scaled Chandelier trailing stop (wide enough for 15m noise, tight enough for DD control)
    const trailStop = clamp(5.0 * s.sigma, 0.018, 0.036);
    const hardStop = clamp(4.2 * s.sigma, 0.016, 0.030);

    // 1) Hard loss stop or trailing stop hit
    if (pnl <= -hardStop || ddFromPeak >= trailStop) {
      s.cooldownUntilStep = stepIndex + 8;
      return tryPlaceSellAll(s, t, cBig);
    }

    // 2) Structural trend breakdown: EMA fast crosses below EMA slow and close below slow EMA
    if (s.barsHeld >= 4 && s.emaFast < s.emaSlow && cNum < s.emaSlow) {
      s.cooldownUntilStep = stepIndex + 6;
      return tryPlaceSellAll(s, t, cBig);
    }

    return HOLD;
  }

  // Late-window compliance safeguard: guarantee >= 1 filled trade on 288-step window
  if (stepIndex >= 285 && confirmedTrades === 0 && !complianceOrderPlaced && !anyPendingBuy(t)) {
    // Pick the calmest asset (lowest sigma) among those already seen
    let calmest = s;
    for (const a of assets.values()) {
      if (a.sigma < calmest.sigma) calmest = a;
    }
    if (s.name === calmest.name || stepIndex >= 286) {
      const dec = tryPlaceBuy(s, t, MIN_PCT);
      if (dec.action === 'buy') {
        complianceOrderPlaced = true;
        return dec;
      }
    }
    return HOLD;
  }

  // No new speculative entries in the last 6 bars (90m) — insufficient runway for 60 bps round-trip fee
  if (stepIndex >= 282) return HOLD;

  // Respect post-stop cooldown and warmup
  if (n < 20 || stepIndex < s.cooldownUntilStep) return HOLD;

  // Compute Donchian 24-bar prior high (excluding current bar)
  const lookbackStart = Math.max(0, n - 25);
  let prevHigh24 = 0;
  for (let i = lookbackStart; i < n - 1; i++) {
    if (s.closes[i]! > prevHigh24) prevHigh24 = s.closes[i]!;
  }

  const z16 = s.ret16 / (s.sigma * 4.0);
  const z8 = s.ret8 / (s.sigma * Math.SQRT2 * 2.0);
  const slowRising = s.emaSlowHistory.length >= 5 && s.emaSlow > s.emaSlowHistory[s.emaSlowHistory.length - 5]!;
  const breadth = computeBreadth();

  // Intrabar shock / upper-wick rejection veto
  const shockRange = intrabarRange > Math.max(0.045, 9.0 * s.sigma);
  const upperWickRatio = hNum > lNum ? (hNum - cNum) / (hNum - lNum) : 0;
  if (shockRange || upperWickRatio > 0.65 || cNum < oNum * 0.994) return HOLD;

  // Trend alignment + Donchian breakout + fee-cleared momentum + efficiency ratio
  const trendAligned = cNum > s.emaFast && s.emaFast > s.emaSlow && slowRising;
  const breakout = cNum >= prevHigh24 * 0.998;
  const cleanTrend = s.er16 >= 0.36 || (s.er8 >= 0.48 && s.er16 >= 0.28);

  // Broad altcoin regime vs idiosyncratic single-asset breakout
  const minZ16 = breadth >= 2 ? 1.65 : 2.15;
  const minRet16 = breadth >= 2 ? 0.015 : 0.020;
  const minEr = breadth >= 2 ? 0.34 : 0.44;

  if (
    trendAligned &&
    breakout &&
    cleanTrend &&
    s.er16 >= minEr &&
    s.ret16 >= minRet16 &&
    z16 >= minZ16 &&
    s.ret8 >= 0.005 &&
    z8 >= 0.9
  ) {
    // Inverse-volatility position sizing: calm assets get larger size, noisy assets smaller
    const baseTarget = breadth >= 2 ? 0.42 : 0.30;
    const volScale = clamp(0.0033 / s.sigma, 0.60, 1.25);
    const pct = Math.round(clamp(baseTarget * volScale * 100, MIN_PCT, 55));
    return tryPlaceBuy(s, t, pct);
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
