// Binance USDT-M Perpetual Futures "Pump Scanner"
// Pure signal detection, trade plan math, ATR(14), and paper-journal updater (unit-tested offline),
// plus rate-limited Binance Futures REST scanner used by server.mjs.

import { binanceLimiter } from './binance-limiter.mjs';

const FAPI_BASE = 'https://fapi.binance.com';
const EXCHANGE_INFO_TTL_MS = 60 * 60 * 1000; // 1 hour
const SCAN_CONCURRENCY = 5;

let exchangeInfoCache = null; // { t, symbols: Set<string> }
let latestScanCache = null;

/**
 * Normalizes a raw Binance kline array or candle object into
 * { openTime, closeTime, open, high, low, close, volume, quoteVolume, isClosed }.
 * `nowMs` is used when `isClosed` isn't explicitly provided.
 */
export function normalizeCandle(raw, nowMs = Date.now()) {
  if (Array.isArray(raw)) {
    const openTime = Number(raw[0]);
    const closeTime = Number(raw[6]);
    return {
      openTime,
      closeTime,
      open: Number(raw[1]),
      high: Number(raw[2]),
      low: Number(raw[3]),
      close: Number(raw[4]),
      volume: Number(raw[5]),
      quoteVolume: Number(raw[7]),
      isClosed: Number.isFinite(closeTime) ? closeTime <= nowMs : true,
    };
  }
  const openTime = Number(raw.openTime ?? raw.time ?? 0);
  const closeTime = Number(raw.closeTime ?? (openTime + 3600_000 - 1));
  return {
    openTime,
    closeTime,
    open: Number(raw.open),
    high: Number(raw.high),
    low: Number(raw.low),
    close: Number(raw.close),
    volume: Number(raw.volume ?? 0),
    quoteVolume: Number(raw.quoteVolume ?? raw.qvol ?? 0),
    isClosed: typeof raw.isClosed === 'boolean' ? raw.isClosed : closeTime <= nowMs,
  };
}

/**
 * Wilder's ATR(14) over candles (oldest first).
 * Returns an array aligned 1:1 with `candles`; NaN before index 13.
 */
export function atr14(candles, len = 14) {
  const n = candles.length;
  const out = new Array(n).fill(NaN);
  if (n < len) return out;

  const tr = new Array(n);
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    if (i === 0) {
      tr[i] = c.high - c.low;
    } else {
      const pc = candles[i - 1].close;
      tr[i] = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    }
  }

  let sum = 0;
  for (let i = 0; i < len; i++) sum += tr[i];
  let prev = sum / len;
  out[len - 1] = prev;
  for (let i = len; i < n; i++) {
    prev = (prev * (len - 1) + tr[i]) / len;
    out[i] = prev;
  }
  return out;
}

/**
 * Evaluates the Pump Scanner rule on the last CLOSED 1H candle.
 * Rule:
 *   ret24 = close[i] / close[i - 24] - 1 >= pumpPct / 100  (default 20%)
 *   vol24 = sum(quoteVolume[i - 23 .. i])
 *   avg7  = sum(quoteVolume[i - 192 .. i - 25]) / 7
 *   vol24 >= volMult * avg7                                (default 3)
 *   Cooldown: ignore symbol for cooldownHours (default 72) after lastFiredMs.
 *   Funding filter: if lastFundingRate > fundingLimit (default 0.001), mark highFunding = true.
 */
export function detectPump(rawCandles, opts = {}) {
  const pumpPct = Number(opts.pumpPct ?? 20);
  const volMult = Number(opts.volMult ?? 3);
  const cooldownHours = Number(opts.cooldownHours ?? 72);
  const fundingLimit = Number(opts.fundingLimit ?? 0.001);
  const lastFundingRate = opts.lastFundingRate != null ? Number(opts.lastFundingRate) : null;
  const lastFiredMs = opts.lastFiredMs != null ? Number(opts.lastFiredMs) : null;
  const nowMs = opts.nowMs ?? Date.now();

  const closed = rawCandles
    .map((c) => normalizeCandle(c, nowMs))
    .filter((c) => c.isClosed);

  const i = closed.length - 1;
  // Need i - 24 - 168 >= 0 => i >= 192 (at least 193 closed candles)
  if (i < 192) {
    return { signal: false, reason: 'insufficient-history' };
  }

  const signalCandle = closed[i];
  const signalTime = signalCandle.openTime;

  if (lastFiredMs != null && Number.isFinite(lastFiredMs)) {
    const elapsedMs = signalTime - lastFiredMs;
    if (elapsedMs >= 0 && elapsedMs < cooldownHours * 3600_000) {
      return { signal: false, reason: 'cooldown', signalTime };
    }
  }

  const baseClose = closed[i - 24].close;
  if (!(baseClose > 0) || !(signalCandle.close > 0)) {
    return { signal: false, reason: 'invalid-price' };
  }

  const ret24 = signalCandle.close / baseClose - 1;
  if (ret24 < pumpPct / 100) {
    return { signal: false, reason: 'ret24', ret24 };
  }

  let vol24 = 0;
  for (let k = i - 23; k <= i; k++) vol24 += closed[k].quoteVolume;

  let vol168 = 0;
  for (let k = i - 192; k <= i - 25; k++) vol168 += closed[k].quoteVolume;
  const avg7 = vol168 / 7;

  const volRatio = avg7 > 0 ? vol24 / avg7 : 0;
  if (!(avg7 > 0) || volRatio < volMult) {
    return { signal: false, reason: 'volume', ret24, vol24, avg7, volRatio };
  }

  const atrArr = atr14(closed, 14);
  const atr = atrArr[i];
  if (!Number.isFinite(atr) || atr <= 0) {
    return { signal: false, reason: 'invalid-atr' };
  }

  const highFunding = Number.isFinite(lastFundingRate) && lastFundingRate > fundingLimit;

  return {
    signal: true,
    reason: highFunding ? 'high-funding' : 'ok',
    candleIndex: i,
    signalTime,
    closeTime: signalCandle.closeTime,
    close: signalCandle.close,
    ret24,
    vol24,
    avg7,
    volRatio,
    atr,
    lastFundingRate,
    highFunding,
  };
}

/**
 * Builds a long-only trade plan and position-size calculation for a signal.
 */
export function buildPlan({
  entry,
  atr,
  accountSize = 100,
  riskPct = 1,
  leverage = 3,
  entryTimeMs = Date.now(),
}) {
  const px = Number(entry);
  const a = Number(atr);
  const eq = Math.max(0, Number(accountSize) || 0);
  const rPct = Math.max(0, Number(riskPct) || 0);
  const lev = Math.max(1, Number(leverage) || 1);

  const stop = px - 2 * a;
  const riskPerUnit = px - stop;
  const target = px + 1.5 * riskPerUnit;
  const expiryMs = entryTimeMs + 24 * 3600_000;

  const riskUsd = eq * (rPct / 100);
  const rawQty = riskPerUnit > 0 ? riskUsd / riskPerUnit : 0;
  const maxQty = px > 0 ? (eq * lev) / px : 0;
  const qty = Math.min(rawQty, maxQty);
  const notional = qty * px;
  const margin = lev > 0 ? notional / lev : notional;

  // Isolated-margin long liquidation approximation (0.5% maintenance margin)
  const liqPrice = px * (1 - 1 / lev + 0.005);
  const liqWarning = stop <= liqPrice;
  const leverageWarning = lev > 5;

  return {
    entry: px,
    atr: a,
    stop,
    target,
    expiryMs,
    qty,
    notional,
    margin,
    liqPrice,
    liqWarning,
    leverageWarning,
  };
}

/**
 * Updates an open paper-journal entry using new closed 1H candles.
 * Rules:
 *   - Entry fills at the open of the first closed candle after `signalTime`.
 *   - Within each candle (0..23), stop is checked before target; gaps past a level fill at open.
 *   - After 24 candles (candle index 24), close at that candle's open.
 *   - Deduct 0.07% per side (fee + slippage) in R.
 *   - R = (exit - entry) / (entry - stop) - costsInR.
 */
export function updateJournalEntry(entryRecord, rawCandles, opts = {}) {
  if (!entryRecord || entryRecord.status !== 'Open') return entryRecord;
  const costPerSide = opts.costPerSide ?? 0.0007;
  const nowMs = opts.nowMs ?? Date.now();

  const postCandles = rawCandles
    .map((c) => normalizeCandle(c, nowMs))
    .filter((c) => c.isClosed && c.openTime > entryRecord.signalTime)
    .sort((a, b) => a.openTime - b.openTime);

  if (!postCandles.length) return entryRecord;

  const fillCandle = postCandles[0];
  const fillPrice = fillCandle.open;
  const fillTime = fillCandle.openTime;
  const stop = Number(entryRecord.plan.stop);
  const target = Number(entryRecord.plan.target);
  const riskPerUnit = fillPrice - stop;

  let outcome = null;
  let exitPrice = null;
  let exitTime = null;

  for (let idx = 0; idx < postCandles.length; idx++) {
    const c = postCandles[idx];
    if (idx >= 24) {
      outcome = 'Time';
      exitPrice = c.open;
      exitTime = c.openTime;
      break;
    }
    if (c.open <= stop) {
      outcome = 'SL';
      exitPrice = c.open;
      exitTime = c.openTime;
      break;
    }
    if (c.open >= target) {
      outcome = 'TP';
      exitPrice = c.open;
      exitTime = c.openTime;
      break;
    }
    if (c.low <= stop) {
      outcome = 'SL';
      exitPrice = stop;
      exitTime = c.openTime;
      break;
    }
    if (c.high >= target) {
      outcome = 'TP';
      exitPrice = target;
      exitTime = c.openTime;
      break;
    }
  }

  if (!outcome) {
    return { ...entryRecord, fillPrice, fillTime };
  }

  const grossR = riskPerUnit > 0 ? (exitPrice - fillPrice) / riskPerUnit : 0;
  const costsR = riskPerUnit > 0 ? ((fillPrice + exitPrice) * costPerSide) / riskPerUnit : 0;
  const r = grossR - costsR;

  return {
    ...entryRecord,
    status: outcome,
    outcome,
    fillPrice,
    fillTime,
    exitPrice,
    exitTime,
    r,
  };
}

// ---------------------------------------------------------------------------
// Binance Futures REST client (rate-limited, cached exchangeInfo)
// ---------------------------------------------------------------------------

async function fetchJson(url) {
  return binanceLimiter.fetchJson(url, { priority: 'high', timeoutMs: 12000 });
}

export async function getTradingUsdtPerps(force = false) {
  const now = Date.now();
  if (!force && exchangeInfoCache && now - exchangeInfoCache.t < EXCHANGE_INFO_TTL_MS) {
    return exchangeInfoCache.symbols;
  }
  const info = await fetchJson(`${FAPI_BASE}/fapi/v1/exchangeInfo`);
  const symbols = new Set();
  for (const s of info?.symbols || []) {
    if (s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING') {
      symbols.add(s.symbol);
    }
  }
  exchangeInfoCache = { t: now, symbols };
  return symbols;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function getLatestScan() {
  return latestScanCache;
}

/**
 * Runs a full Binance USDT-M perpetual pump scan.
 * Fetches exchangeInfo (1h cached), 24hr tickers, premiumIndex, and 1H klines (limit 220)
 * for symbols with priceChangePercent >= prefilterPct (and any `extraSymbols` for open journal tracking).
 */
export async function scanBinanceFutures(opts = {}) {
  const pumpPct = Number(opts.pumpPct ?? 20);
  const volMult = Number(opts.volMult ?? 3);
  const fundingLimit = Number(opts.fundingLimit ?? 0.001);
  const prefilterPct = Number(opts.prefilterPct ?? Math.min(15, pumpPct));
  const extraSymbols = Array.isArray(opts.extraSymbols) ? opts.extraSymbols : [];
  const nowMs = Date.now();

  const [perps, tickers, premiums] = await Promise.all([
    getTradingUsdtPerps(),
    fetchJson(`${FAPI_BASE}/fapi/v1/ticker/24hr`),
    fetchJson(`${FAPI_BASE}/fapi/v1/premiumIndex`),
  ]);

  const fundingMap = new Map();
  for (const p of premiums || []) {
    if (p?.symbol) fundingMap.set(p.symbol, Number(p.lastFundingRate));
  }

  const candidateSet = new Set();
  for (const t of tickers || []) {
    if (!perps.has(t.symbol)) continue;
    if (Number(t.priceChangePercent) >= prefilterPct) candidateSet.add(t.symbol);
  }

  const fetchList = [...new Set([...candidateSet, ...extraSymbols.filter((s) => perps.has(s))])];
  const klinesBySymbol = {};
  const signals = [];

  await mapLimit(fetchList, SCAN_CONCURRENCY, async (symbol) => {
    try {
      const raw = await fetchJson(`${FAPI_BASE}/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=220`);
      const closed = raw.map((c) => normalizeCandle(c, nowMs)).filter((c) => c.isClosed);
      if (extraSymbols.includes(symbol)) {
        // Keep recent closed candles for journal updates
        klinesBySymbol[symbol] = closed.slice(-48);
      }
      if (!candidateSet.has(symbol)) return;

      const lastFundingRate = fundingMap.get(symbol) ?? null;
      const res = detectPump(closed, {
        pumpPct,
        volMult,
        fundingLimit,
        lastFundingRate,
        nowMs,
      });
      if (res.signal) {
        signals.push({
          symbol,
          ...res,
        });
      }
    } catch {
      // Skip individual symbol errors quietly so one bad response doesn't abort the scan
    }
  });

  signals.sort((a, b) => b.ret24 - a.ret24);

  const result = {
    scannedAt: nowMs,
    totalSymbols: perps.size,
    candidates: candidateSet.size,
    signals,
    klinesBySymbol,
  };
  latestScanCache = result;
  return result;
}
