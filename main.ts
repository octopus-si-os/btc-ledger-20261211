// BTC Ledger Strategy — Iteration 1 (Baseline: Exact Ledger Mirror + Multi-Hour Dual-EMA Breakout)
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
  amount: bigint; // spend pBTC for buy; quantity (1e-12 units) for sell
  t: number;      // timestamp of candle when order was decided
}

interface AssetState {
  qty: bigint;
  latestClose: bigint;
  pending: PendingOrder | null;
  closes: number[];
  emaFast: number;
  emaSlow: number;
  entryPrice: number;
  barsHeld: number;
}

const assets = new Map<string, AssetState>();
let btcBalance = PBTC_PER_BTC;
let confirmedTrades = 0;
let currentStepT: number | null = null;
let peakEquity = PBTC_PER_BTC;

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(x: bigint): bigint {
  return (x * (BPS - FEE_BPS)) / BPS;
}

function getOrCreate(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      qty: 0n,
      latestClose: 0n,
      pending: null,
      closes: [],
      emaFast: 0,
      emaSlow: 0,
      entryPrice: 0,
      barsHeld: 0,
    };
    assets.set(name, s);
  }
  return s;
}

function expireMissedPending(t: number): void {
  // Any pending order from an earlier step whose next step (p.t + STEP_MS) has passed without a candle was rejected.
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
        s.entryPrice = Number(open);
        s.barsHeld = 0;
      }
    } else {
      const gross = valueOf(p.amount, open);
      const proceeds = afterFee(gross);
      btcBalance += proceeds;
      s.qty -= p.amount;
      confirmedTrades += 1;
      if (s.qty === 0n) {
        s.entryPrice = 0;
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
      // Reserve both unsettled buys from previous step (t - STEP_MS) and buys placed in this step (t).
      if (s.pending.t === t || s.pending.t + STEP_MS === t) {
        sum += s.pending.amount;
      }
    }
  }
  return sum;
}

function tryPlaceBuy(s: AssetState, t: number, pct: number): Decision {
  const clamped = Math.max(MIN_PCT, Math.min(MAX_PCT, Math.floor(pct)));
  const eq = computeEquity();
  const avail = btcBalance - reservedBuyBtc(t);
  if (avail <= 0n || eq <= 0n) return HOLD;
  // Choose largest valid pct <= clamped whose spend fits available BTC.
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
  const want = (eq * 100n) / 100n;
  const q = (want * QTY_PER_UNIT) / latestClose;
  if (q === 0n) return HOLD;
  const sellQty = q >= s.qty ? s.qty : q;
  s.pending = { side: 'sell', amount: sellQty, t };
  return { action: 'sell', pct: 100 };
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

  if (currentStepT === null || t !== currentStepT) {
    expireMissedPending(t);
    currentStepT = t;
  }

  const oBig = BigInt(open);
  const cBig = BigInt(close);
  if (oBig <= 0n || cBig <= 0n) return HOLD;

  const s = getOrCreate(asset);
  settleAssetPending(s, t, oBig);
  s.latestClose = cBig;

  const eqNow = computeEquity();
  if (eqNow > peakEquity) peakEquity = eqNow;

  const cNum = Number(cBig);
  s.closes.push(cNum);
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

  if (s.qty > 0n) {
    s.barsHeld += 1;
    const pnl = s.entryPrice > 0 ? cNum / s.entryPrice - 1 : 0;
    // Exit on hard stop (-2.5%) or trend break below fast EMA after minimum hold
    if (pnl <= -0.025 || (s.barsHeld >= 2 && cNum < s.emaFast && s.emaFast < s.emaSlow)) {
      return tryPlaceSellAll(s, t, cBig);
    }
    if (s.barsHeld >= 4 && cNum < s.emaFast * 0.994) {
      return tryPlaceSellAll(s, t, cBig);
    }
    return HOLD;
  }

  // Entry: require warmup (12 bars = 3h), dual-EMA uptrend, and 12-bar return > 1.2% (> 2x round-trip fee)
  if (n >= 12) {
    const ret12 = cNum / s.closes[n - 12]! - 1;
    if (cNum > s.emaFast && s.emaFast > s.emaSlow && ret12 >= 0.012) {
      return tryPlaceBuy(s, t, 30);
    }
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
