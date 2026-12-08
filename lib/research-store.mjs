// Research Data Store: downloads and permanently stores Binance USDT-M futures
// 1H klines, funding rate history, and crowd-positioning metrics in data/research/.
// All Binance calls go through lib/binance-limiter.mjs (max 2 in flight, weight + 418/429 guard).

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { safeName } from './history-store.mjs';
import { binanceLimiter, BinanceRateLimitError } from './binance-limiter.mjs';

const FAPI_BASE = 'https://fapi.binance.com';
const DAY_MS = 86400_000;
const HOUR_MS = 3600_000;

export const DATASETS = {
  'klines-1h': {
    dir: 'klines-1h',
    timeCol: 'openTime',
    columns: ['openTime', 'open', 'high', 'low', 'close', 'baseVolume', 'quoteVolume', 'trades', 'takerBuyBase', 'takerBuyQuote'],
  },
  funding: {
    dir: 'funding',
    timeCol: 'fundingTime',
    columns: ['fundingTime', 'fundingRate', 'markPrice'],
  },
  'positioning-1h': {
    dir: 'positioning-1h',
    timeCol: 'time',
    columns: [
      'time', 'sumOpenInterest', 'sumOpenInterestValue',
      'globalLongAccount', 'globalShortAccount', 'globalRatio',
      'topPosLong', 'topPosShort', 'topPosRatio',
      'topAcctLong', 'topAcctShort', 'topAcctRatio',
      'takerBuySellRatio', 'takerBuyVol', 'takerSellVol',
    ],
  },
};

export function serializeCsv(columns, rows) {
  const lines = [columns.join(',')];
  for (const r of rows) {
    lines.push(columns.map((c) => (r[c] == null || Number.isNaN(r[c]) ? '' : String(r[c]))).join(','));
  }
  return lines.join('\n') + '\n';
}

export function parseCsv(text, columns, timeCol) {
  const lines = String(text || '').trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const hdr = lines[0].split(',');
  const idxMap = columns.map((c) => hdr.indexOf(c));
  const tIdx = hdr.indexOf(timeCol);
  if (tIdx < 0) return [];
  const out = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const parts = lines[i].split(',');
    const t = Number(parts[tIdx]);
    if (!Number.isFinite(t)) continue;
    const obj = {};
    for (let j = 0; j < columns.length; j++) {
      const k = idxMap[j];
      const raw = k >= 0 ? parts[k] : '';
      obj[columns[j]] = raw === '' || raw == null ? null : Number(raw);
    }
    out.push(obj);
  }
  return out;
}

/**
 * Merges the 5 Binance /futures/data/* responses into one row per timestamp (ms), sorted ascending.
 */
export function mergePositioningRows({
  openInterest = [],
  globalRatio = [],
  topPosRatio = [],
  topAcctRatio = [],
  takerRatio = [],
} = {}) {
  const byTime = new Map();
  const ensure = (ts) => {
    const t = Number(ts);
    if (!Number.isFinite(t)) return null;
    let row = byTime.get(t);
    if (!row) {
      row = {
        time: t,
        sumOpenInterest: null, sumOpenInterestValue: null,
        globalLongAccount: null, globalShortAccount: null, globalRatio: null,
        topPosLong: null, topPosShort: null, topPosRatio: null,
        topAcctLong: null, topAcctShort: null, topAcctRatio: null,
        takerBuySellRatio: null, takerBuyVol: null, takerSellVol: null,
      };
      byTime.set(t, row);
    }
    return row;
  };

  for (const r of openInterest || []) {
    const row = ensure(r.timestamp ?? r.time);
    if (!row) continue;
    row.sumOpenInterest = Number(r.sumOpenInterest);
    row.sumOpenInterestValue = Number(r.sumOpenInterestValue);
  }
  for (const r of globalRatio || []) {
    const row = ensure(r.timestamp ?? r.time);
    if (!row) continue;
    row.globalLongAccount = Number(r.longAccount);
    row.globalShortAccount = Number(r.shortAccount);
    row.globalRatio = Number(r.longShortRatio ?? r.ratio);
  }
  for (const r of topPosRatio || []) {
    const row = ensure(r.timestamp ?? r.time);
    if (!row) continue;
    row.topPosLong = Number(r.longAccount ?? r.longPosition);
    row.topPosShort = Number(r.shortAccount ?? r.shortPosition);
    row.topPosRatio = Number(r.longShortRatio ?? r.ratio);
  }
  for (const r of topAcctRatio || []) {
    const row = ensure(r.timestamp ?? r.time);
    if (!row) continue;
    row.topAcctLong = Number(r.longAccount);
    row.topAcctShort = Number(r.shortAccount);
    row.topAcctRatio = Number(r.longShortRatio ?? r.ratio);
  }
  for (const r of takerRatio || []) {
    const row = ensure(r.timestamp ?? r.time);
    if (!row) continue;
    row.takerBuySellRatio = Number(r.buySellRatio);
    row.takerBuyVol = Number(r.buyVol);
    row.takerSellVol = Number(r.sellVol);
  }

  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

async function atomicWrite(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, filePath);
}

export class ResearchStore {
  constructor({ dir, limiter = binanceLimiter, enabled = true, nowFn = () => Date.now(), logFn = console.warn } = {}) {
    this.dir = dir;
    this.limiter = limiter;
    this.enabled = enabled;
    this.nowFn = nowFn;
    this.logFn = logFn;
    this.manifest = null;
    this.running = false;
    this.job = { phase: null, done: 0, total: 0, currentSymbol: null };
    this.timer = null;
    this.locks = new Map();
  }

  manifestPath() {
    return path.join(this.dir, 'manifest.json');
  }

  csvPath(dataset, symbol) {
    const cfg = DATASETS[dataset];
    if (!cfg) throw new Error(`Unknown dataset: ${dataset}`);
    return path.join(this.dir, cfg.dir, `${safeName(symbol)}.csv`);
  }

  async loadManifest() {
    if (this.manifest) return this.manifest;
    try {
      const raw = await fs.readFile(this.manifestPath(), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.symbols === 'object') {
        this.manifest = { banUntil: 0, lastError: null, lastRunAt: null, ...parsed };
        return this.manifest;
      }
    } catch { /* fresh manifest */ }
    this.manifest = { banUntil: 0, lastError: null, lastRunAt: null, symbols: {} };
    return this.manifest;
  }

  async saveManifest() {
    if (!this.manifest) return;
    await atomicWrite(this.manifestPath(), JSON.stringify(this.manifest, null, 2));
  }

  locked(key, fn) {
    const run = (this.locks.get(key) || Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => {});
    this.locks.set(key, tail);
    tail.then(() => { if (this.locks.get(key) === tail) this.locks.delete(key); });
    return run;
  }

  /** Appends new rows to a dataset CSV atomically, keeping rows sorted by time with no duplicates. */
  async appendRows(dataset, symbol, newRows) {
    const cfg = DATASETS[dataset];
    if (!cfg) throw new Error(`Unknown dataset: ${dataset}`);
    return this.locked(`${dataset}:${symbol}`, async () => {
      const file = this.csvPath(dataset, symbol);
      let existing = [];
      try {
        existing = parseCsv(await fs.readFile(file, 'utf8'), cfg.columns, cfg.timeCol);
      } catch { /* new file */ }

      const byTime = new Map();
      for (const r of existing) byTime.set(r[cfg.timeCol], r);
      for (const r of newRows) {
        const t = Number(r[cfg.timeCol]);
        if (Number.isFinite(t)) byTime.set(t, r);
      }
      const merged = [...byTime.values()].sort((a, b) => a[cfg.timeCol] - b[cfg.timeCol]);
      if (merged.length) {
        await atomicWrite(file, serializeCsv(cfg.columns, merged));
      }

      const m = await this.loadManifest();
      m.symbols[symbol] ||= {};
      m.symbols[symbol][dataset] = {
        firstTime: merged.length ? merged[0][cfg.timeCol] : null,
        lastTime: merged.length ? merged[merged.length - 1][cfg.timeCol] : null,
        rows: merged.length,
        updatedAt: this.nowFn(),
        error: null,
      };
      await this.saveManifest();
      return m.symbols[symbol][dataset];
    });
  }

  async recordSymbolError(dataset, symbol, errMsg) {
    const m = await this.loadManifest();
    m.symbols[symbol] ||= {};
    m.symbols[symbol][dataset] = {
      ...(m.symbols[symbol][dataset] || { firstTime: null, lastTime: null, rows: 0 }),
      updatedAt: this.nowFn(),
      error: String(errMsg).slice(0, 200),
    };
    await this.saveManifest();
  }

  async readDataset(dataset, symbol, { from = null, to = null } = {}) {
    const cfg = DATASETS[dataset];
    if (!cfg) throw new Error(`Unknown dataset: ${dataset}`);
    try {
      const text = await fs.readFile(this.csvPath(dataset, symbol), 'utf8');
      let rows = parseCsv(text, cfg.columns, cfg.timeCol);
      if (Number.isFinite(from)) rows = rows.filter((r) => r[cfg.timeCol] >= from);
      if (Number.isFinite(to)) rows = rows.filter((r) => r[cfg.timeCol] <= to);
      return rows;
    } catch {
      return [];
    }
  }

  async readBulk(dataset, symbols, { from = null, to = null } = {}) {
    const cfg = DATASETS[dataset];
    if (!cfg) throw new Error(`Unknown dataset: ${dataset}`);
    const data = {};
    for (const sym of symbols) {
      const rows = await this.readDataset(dataset, sym, { from, to });
      data[sym] = rows.map((r) => cfg.columns.map((c) => r[c]));
    }
    return { dataset, columns: cfg.columns, data };
  }

  async status() {
    const m = await this.loadManifest();
    const symbolNames = Object.keys(m.symbols);
    let totalRows = 0;
    let errorCount = 0;
    let lastUpdate = m.lastRunAt;
    for (const s of symbolNames) {
      for (const ds of Object.keys(DATASETS)) {
        const info = m.symbols[s]?.[ds];
        if (!info) continue;
        totalRows += info.rows || 0;
        if (info.error) errorCount++;
        if (info.updatedAt && (!lastUpdate || info.updatedAt > lastUpdate)) lastUpdate = info.updatedAt;
      }
    }
    return {
      enabled: this.enabled,
      running: this.running,
      job: this.job,
      symbolsStored: symbolNames.length,
      totalRows,
      errorCount,
      lastUpdate,
      banUntil: Math.max(m.banUntil || 0, this.limiter.banUntil || 0),
      lastError: m.lastError,
      limiter: this.limiter.status(),
    };
  }

  // --- Network fetchers (routed through shared limiter) ----------------------

  async getTradingSymbols() {
    const info = await this.limiter.fetchJson(`${FAPI_BASE}/fapi/v1/exchangeInfo`, { priority: 'normal' });
    const out = [];
    for (const s of info?.symbols || []) {
      if (s.contractType === 'PERPETUAL' && s.quoteAsset === 'USDT' && s.status === 'TRADING') {
        out.push(s.symbol);
      }
    }
    return out;
  }

  async updateKlines(symbol) {
    const m = await this.loadManifest();
    const lastTime = m.symbols[symbol]?.['klines-1h']?.lastTime;
    const now = this.nowFn();
    let cursor = Number.isFinite(lastTime) ? lastTime + HOUR_MS : now - 365 * DAY_MS;
    const collected = [];

    while (cursor < now - HOUR_MS) {
      const url = `${FAPI_BASE}/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=1h&limit=1500&startTime=${cursor}`;
      const raw = await this.limiter.fetchJson(url, { priority: 'normal' });
      if (!Array.isArray(raw) || !raw.length) break;
      for (const k of raw) {
        const closeTime = Number(k[6]);
        if (Number.isFinite(closeTime) && closeTime > now) continue; // closed bars only
        collected.push({
          openTime: Number(k[0]),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          baseVolume: Number(k[5]),
          quoteVolume: Number(k[7]),
          trades: Number(k[8]),
          takerBuyBase: Number(k[9]),
          takerBuyQuote: Number(k[10]),
        });
      }
      const lastOpen = Number(raw[raw.length - 1][0]);
      if (raw.length < 1500 || !(lastOpen >= cursor)) break;
      cursor = lastOpen + HOUR_MS;
    }
    if (collected.length) await this.appendRows('klines-1h', symbol, collected);
  }

  async updateFunding(symbol) {
    const m = await this.loadManifest();
    const lastTime = m.symbols[symbol]?.funding?.lastTime;
    const now = this.nowFn();
    let cursor = Number.isFinite(lastTime) ? lastTime + 1 : now - 365 * DAY_MS;
    const collected = [];

    while (cursor < now) {
      const url = `${FAPI_BASE}/fapi/v1/fundingRate?symbol=${encodeURIComponent(symbol)}&limit=1000&startTime=${cursor}`;
      const raw = await this.limiter.fetchJson(url, { priority: 'normal' });
      if (!Array.isArray(raw) || !raw.length) break;
      for (const f of raw) {
        collected.push({
          fundingTime: Number(f.fundingTime),
          fundingRate: Number(f.fundingRate),
          markPrice: f.markPrice != null && f.markPrice !== '' ? Number(f.markPrice) : null,
        });
      }
      const lastT = Number(raw[raw.length - 1].fundingTime);
      if (raw.length < 1000 || !(lastT >= cursor)) break;
      cursor = lastT + 1;
    }
    if (collected.length) await this.appendRows('funding', symbol, collected);
  }

  async fetchPagedData(endpoint, symbol, startMs, endMs) {
    const out = [];
    let cursor = startMs;
    while (cursor < endMs) {
      const url = `${FAPI_BASE}${endpoint}?symbol=${encodeURIComponent(symbol)}&period=1h&limit=500&startTime=${cursor}`;
      const raw = await this.limiter.fetchJson(url, { priority: 'normal' });
      if (!Array.isArray(raw) || !raw.length) break;
      out.push(...raw);
      const lastT = Number(raw[raw.length - 1].timestamp ?? raw[raw.length - 1].time);
      if (raw.length < 500 || !(lastT >= cursor)) break;
      cursor = lastT + HOUR_MS;
    }
    return out;
  }

  async updatePositioning(symbol) {
    const m = await this.loadManifest();
    const lastTime = m.symbols[symbol]?.['positioning-1h']?.lastTime;
    const now = this.nowFn();
    const earliest = now - 30 * DAY_MS;
    const start = Number.isFinite(lastTime) ? Math.max(lastTime + HOUR_MS, earliest) : earliest;
    if (start >= now - HOUR_MS) return;

    const [openInterest, globalRatio, topPosRatio, topAcctRatio, takerRatio] = await Promise.all([
      this.fetchPagedData('/futures/data/openInterestHist', symbol, start, now),
      this.fetchPagedData('/futures/data/globalLongShortAccountRatio', symbol, start, now),
      this.fetchPagedData('/futures/data/topLongShortPositionRatio', symbol, start, now),
      this.fetchPagedData('/futures/data/topLongShortAccountRatio', symbol, start, now),
      this.fetchPagedData('/futures/data/takerlongshortRatio', symbol, start, now),
    ]);

    const merged = mergePositioningRows({ openInterest, globalRatio, topPosRatio, topAcctRatio, takerRatio });
    if (merged.length) await this.appendRows('positioning-1h', symbol, merged);
  }

  async runUpdate() {
    if (this.running) return { started: false, reason: 'already-running' };
    const m = await this.loadManifest();
    const now = this.nowFn();
    const banUntil = Math.max(m.banUntil || 0, this.limiter.banUntil || 0);
    if (now < banUntil) {
      return { started: false, reason: 'banned', banUntil };
    }

    this.running = true;
    m.lastError = null;
    m.lastRunAt = now;
    await this.saveManifest();

    try {
      const symbols = await this.getTradingSymbols();
      // Order of work: positioning first (most time-sensitive), then klines, then funding.
      const phases = [
        ['positioning-1h', (s) => this.updatePositioning(s)],
        ['klines-1h', (s) => this.updateKlines(s)],
        ['funding', (s) => this.updateFunding(s)],
      ];

      for (const [phase, fn] of phases) {
        this.job = { phase, done: 0, total: symbols.length, currentSymbol: null };
        for (const sym of symbols) {
          this.job.currentSymbol = sym;
          try {
            await fn(sym);
          } catch (e) {
            if (e instanceof BinanceRateLimitError || e?.status === 418 || e?.status === 429) {
              const until = e.banUntil || this.limiter.banUntil || (this.nowFn() + 60_000);
              m.banUntil = until;
              m.lastError = e.message;
              await this.saveManifest();
              this.logFn(`[research-store] Halted due to ${e.message} (resume after ${new Date(until).toISOString()})`);
              return { started: true, halted: true, banUntil: until };
            }
            await this.recordSymbolError(phase, sym, e?.message || String(e));
          }
          this.job.done++;
        }
      }
      return { started: true, halted: false };
    } catch (e) {
      if (e instanceof BinanceRateLimitError || e?.status === 418 || e?.status === 429) {
        m.banUntil = e.banUntil || this.limiter.banUntil;
      }
      m.lastError = e?.message || String(e);
      await this.saveManifest();
      this.logFn(`[research-store] Update error: ${m.lastError}`);
      return { started: true, error: m.lastError };
    } finally {
      this.running = false;
      this.job = { phase: null, done: 0, total: 0, currentSymbol: null };
    }
  }

  /** Schedules hourly updates at ~3 minutes past each UTC hour (hh:03:00 UTC). */
  startScheduler() {
    if (!this.enabled || this.timer) return;
    const scheduleNext = () => {
      const now = this.nowFn();
      const hourStart = Math.floor(now / HOUR_MS) * HOUR_MS;
      let next = hourStart + 3 * 60_000;
      if (next <= now) next += HOUR_MS;
      this.timer = setTimeout(async () => {
        this.timer = null;
        if (this.enabled) {
          this.runUpdate().catch(() => {});
          scheduleNext();
        }
      }, Math.max(1000, next - now));
      this.timer.unref?.();
    };
    scheduleNext();
  }

  stopScheduler() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
