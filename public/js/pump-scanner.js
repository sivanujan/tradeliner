// Binance USDT-M Perpetual Futures "Pump Scanner" panel, scheduler,
// position-size calculator, paper forward-test journal, notifications & Telegram relay.

import { apiUrl } from './env.js';
import { $, esc, store, fixed, formatNumber, smartDecimals } from './util.js';
import { t, locale } from './i18n.js';
import { chime } from './alerts.js';

const SETTINGS_KEY = 'pump.settings';
const COOLDOWN_KEY = 'pump.cooldowns';
const JOURNAL_KEY = 'pump.journal';

const DEFAULT_SETTINGS = {
  pumpPct: 20,
  volMult: 3,
  cooldownHours: 72,
  fundingLimit: 0.001,
  scanEnabled: true,
  notifyEnabled: true,
  telegramEnabled: false,
  telegramToken: '',
  telegramChatId: '',
  accountSize: 100,
  riskPct: 1,
  leverage: 3,
};

function calcPlan({ entry, atr, accountSize, riskPct, leverage, entryTimeMs }) {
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
  const liqPrice = px * (1 - 1 / lev + 0.005);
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
    liqWarning: stop <= liqPrice,
    leverageWarning: lev > 5,
  };
}

function updateJournalWithCandles(entryRecord, closedCandles, costPerSide = 0.0007) {
  if (!entryRecord || entryRecord.status !== 'Open' || !Array.isArray(closedCandles)) return entryRecord;
  const post = closedCandles
    .filter((c) => c.isClosed && c.openTime > entryRecord.signalTime)
    .sort((a, b) => a.openTime - b.openTime);
  if (!post.length) return entryRecord;

  const fillPrice = post[0].open;
  const fillTime = post[0].openTime;
  const stop = Number(entryRecord.plan.stop);
  const target = Number(entryRecord.plan.target);
  const riskPerUnit = fillPrice - stop;

  let outcome = null;
  let exitPrice = null;
  let exitTime = null;

  for (let idx = 0; idx < post.length; idx++) {
    const c = post[idx];
    if (idx >= 24) { outcome = 'Time'; exitPrice = c.open; exitTime = c.openTime; break; }
    if (c.open <= stop) { outcome = 'SL'; exitPrice = c.open; exitTime = c.openTime; break; }
    if (c.open >= target) { outcome = 'TP'; exitPrice = c.open; exitTime = c.openTime; break; }
    if (c.low <= stop) { outcome = 'SL'; exitPrice = stop; exitTime = c.openTime; break; }
    if (c.high >= target) { outcome = 'TP'; exitPrice = target; exitTime = c.openTime; break; }
  }

  if (!outcome) return { ...entryRecord, fillPrice, fillTime };

  const grossR = riskPerUnit > 0 ? (exitPrice - fillPrice) / riskPerUnit : 0;
  const costsR = riskPerUnit > 0 ? ((fillPrice + exitPrice) * costPerSide) / riskPerUnit : 0;
  return {
    ...entryRecord,
    status: outcome,
    outcome,
    fillPrice,
    fillTime,
    exitPrice,
    exitTime,
    r: grossR - costsR,
  };
}

function summarizeJournal(entries) {
  const closed = entries.filter((e) => e.status === 'TP' || e.status === 'SL' || e.status === 'Time');
  const wins = closed.filter((e) => e.r > 0);
  const losses = closed.filter((e) => e.r <= 0);
  const gp = wins.reduce((s, e) => s + e.r, 0);
  const gl = losses.reduce((s, e) => s + e.r, 0);
  const totalR = gp + gl;
  return {
    trades: closed.length,
    winRate: closed.length ? (wins.length / closed.length) * 100 : null,
    profitFactor: gl < 0 ? gp / -gl : gp > 0 ? Infinity : null,
    avgR: closed.length ? totalR / closed.length : null,
    totalR,
  };
}

function fmtPrice(v) {
  if (!Number.isFinite(v)) return '—';
  return formatNumber(v, smartDecimals(v));
}

function fmtCountdown(targetMs) {
  const diff = Math.max(0, targetMs - Date.now());
  const h = Math.floor(diff / 3600_000);
  const m = Math.floor((diff % 3600_000) / 60_000);
  const s = Math.floor((diff % 60_000) / 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export class PumpScannerPanel {
  constructor({ onPick, evaluate = true }) {
    this.onPick = onPick;
    this.evaluate = evaluate;
    this.el = $('#pump-scanner');
    this.body = $('#ps-body');
    this.tab = 'signals'; // 'signals' | 'journal' | 'settings'
    this.settings = { ...DEFAULT_SETTINGS, ...store.get(SETTINGS_KEY, {}) };
    this.cooldowns = store.get(COOLDOWN_KEY, {});
    this.journal = store.get(JOURNAL_KEY, []);
    this.signals = [];
    this.lastScanAt = null;
    this.totalSymbols = 0;
    this.scanning = false;
    this.error = '';
    this.researchStatus = null;
    this.nextScanAt = this.computeNextScanAt();
    this.scanTimer = null;
    this.tickTimer = null;

    this.el.querySelector('#ps-close').addEventListener('click', () => this.close());
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('change', (e) => this.onChange(e));
    const handle = this.el.querySelector('.ed-resize');
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const move = (ev) => this.setHeight(window.innerHeight - ev.clientY - 28);
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.dispatchEvent(new Event('resize')); };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });

    if (this.evaluate && this.settings.scanEnabled) {
      this.scheduleNextScan();
    }
  }

  computeNextScanAt() {
    const now = Date.now();
    const hourStart = Math.floor(now / 3600_000) * 3600_000;
    const candidate = hourStart + 30_000; // hh:00:30 UTC
    return candidate > now ? candidate : candidate + 3600_000;
  }

  scheduleNextScan() {
    clearTimeout(this.scanTimer);
    if (!this.settings.scanEnabled) return;
    this.nextScanAt = this.computeNextScanAt();
    this.scanTimer = setTimeout(async () => {
      await this.runScan();
      this.scheduleNextScan();
    }, Math.max(1000, this.nextScanAt - Date.now()));
  }

  setHeight(px) {
    this.el.style.height = `${Math.max(180, Math.min(window.innerHeight * 0.75, px))}px`;
  }

  toggle() { this.el.hidden ? this.open() : this.close(); }

  open() {
    this.el.hidden = false;
    window.dispatchEvent(new Event('resize'));
    this.render();
    clearInterval(this.tickTimer);
    this.tickTimer = setInterval(() => this.updateCountdowns(), 1000);
    if (!this.lastScanAt && !this.scanning) this.runScan();
  }

  close() {
    this.el.hidden = true;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
    window.dispatchEvent(new Event('resize'));
  }

  saveSettings() { store.set(SETTINGS_KEY, this.settings); }
  saveCooldowns() { store.set(COOLDOWN_KEY, this.cooldowns); }
  saveJournal() { store.set(JOURNAL_KEY, this.journal.slice(-1000)); }

  updateCountdowns() {
    if (this.el.hidden) return;
    const nextEl = this.el.querySelector('[data-ps-next]');
    if (nextEl) {
      nextEl.textContent = this.settings.scanEnabled ? fmtCountdown(this.nextScanAt) : t('common.off');
    }
    this.el.querySelectorAll('[data-ps-exp]').forEach((el) => {
      const ms = Number(el.dataset.psExp);
      if (Number.isFinite(ms)) el.textContent = fmtCountdown(ms);
    });
  }

  async runScan() {
    if (this.scanning) return;
    this.scanning = true;
    this.error = '';
    this.render();

    try {
      const openSymbols = [...new Set(this.journal.filter((e) => e.status === 'Open').map((e) => e.symbol))];
      const qs = new URLSearchParams({
        pumpPct: String(this.settings.pumpPct),
        volMult: String(this.settings.volMult),
        fundingLimit: String(this.settings.fundingLimit),
        ...(openSymbols.length ? { extra: openSymbols.join(',') } : {}),
      });
      const r = await fetch(apiUrl(`api/pump/scan?${qs}`), { signal: AbortSignal.timeout(25000) });
      const data = await r.json().catch(() => null);
      if (!r.ok || !data) throw new Error(data?.error || `HTTP ${r.status}`);

      this.lastScanAt = data.scannedAt || Date.now();
      this.totalSymbols = data.totalSymbols || 0;

      // Update open journal entries with newly closed 1H candles
      if (data.klinesBySymbol) {
        let changed = false;
        this.journal = this.journal.map((entry) => {
          if (entry.status !== 'Open') return entry;
          const candles = data.klinesBySymbol[entry.symbol];
          if (!candles) return entry;
          const updated = updateJournalWithCandles(entry, candles);
          if (updated !== entry) changed = true;
          return updated;
        });
        if (changed) this.saveJournal();
      }

      // Filter by local cooldowns & process new signals
      const cooldownMs = this.settings.cooldownHours * 3600_000;
      const activeSignals = [];
      for (const sig of data.signals || []) {
        const lastFired = this.cooldowns[sig.symbol];
        if (lastFired != null && sig.signalTime - lastFired >= 0 && sig.signalTime - lastFired < cooldownMs) {
          continue;
        }
        const plan = calcPlan({
          entry: sig.close,
          atr: sig.atr,
          accountSize: this.settings.accountSize,
          riskPct: this.settings.riskPct,
          leverage: this.settings.leverage,
          entryTimeMs: sig.signalTime,
        });
        const item = { ...sig, plan };
        activeSignals.push(item);

        // Record in cooldowns & journal if not already recorded for this signalTime
        const dup = this.journal.some((j) => j.symbol === sig.symbol && j.signalTime === sig.signalTime);
        if (!dup) {
          this.cooldowns[sig.symbol] = sig.signalTime;
          this.saveCooldowns();

          const status = sig.highFunding ? 'Skipped-funding' : 'Open';
          this.journal.unshift({
            id: `${sig.symbol}_${sig.signalTime}`,
            symbol: sig.symbol,
            signalTime: sig.signalTime,
            ret24: sig.ret24,
            volRatio: sig.volRatio,
            lastFundingRate: sig.lastFundingRate,
            plan,
            status,
            outcome: status,
            r: null,
          });
          this.saveJournal();

          if (!sig.highFunding) {
            this.notifySignal(item);
            if (this.settings.telegramEnabled) this.sendTelegram(item);
          }
        }
      }
      this.signals = activeSignals;
    } catch (e) {
      this.error = e?.message || String(e);
    } finally {
      this.scanning = false;
      this.render();
    }
  }

  notifySignal(item) {
    if (!this.settings.notifyEnabled) return;
    chime();
    if ('Notification' in window) {
      if (Notification.permission === 'default') Notification.requestPermission().catch(() => {});
      if (Notification.permission === 'granted') {
        try {
          new Notification(`Wickline Pump: ${item.symbol}`, {
            body: `+${fixed(item.ret24 * 100, 1)}% | ${fixed(item.volRatio, 1)}x vol | Entry ${fmtPrice(item.plan.entry)}`,
            tag: `pump-${item.symbol}-${item.signalTime}`,
          });
        } catch { /* ignore */ }
      }
    }
  }

  async sendTelegram(item) {
    const token = String(this.settings.telegramToken || '').trim();
    const chatId = String(this.settings.telegramChatId || '').trim();
    if (!token || !chatId) return;
    const fundingStr = item.lastFundingRate != null ? `${fixed(item.lastFundingRate * 100, 4)}%` : 'N/A';
    const expStr = new Date(item.plan.expiryMs).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
    const text = [
      `Pump Signal: ${item.symbol}`,
      `24h: +${fixed(item.ret24 * 100, 2)}% | Vol: ${fixed(item.volRatio, 2)}x | Funding: ${fundingStr}`,
      `Entry: ${fmtPrice(item.plan.entry)} | Stop: ${fmtPrice(item.plan.stop)} | Target: ${fmtPrice(item.plan.target)}`,
      `Qty: ${fixed(item.plan.qty, 4)} | Expiry: ${expStr}`,
    ].join('\n');

    try {
      await fetch(apiUrl('api/pump/telegram'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
        body: JSON.stringify({ token, chatId, text }),
      });
    } catch { /* quiet failure */ }
  }

  exportCsv() {
    const header = ['Symbol', 'Time (UTC)', '24h %', 'Vol x', 'Funding %', 'Entry', 'Stop', 'Target', 'Outcome', 'Fill', 'Exit', 'R'];
    const rows = this.journal.map((j) => [
      j.symbol,
      new Date(j.signalTime).toISOString(),
      fixed(j.ret24 * 100, 2),
      fixed(j.volRatio, 2),
      j.lastFundingRate != null ? fixed(j.lastFundingRate * 100, 4) : '',
      j.plan?.entry ?? '',
      j.plan?.stop ?? '',
      j.plan?.target ?? '',
      j.outcome ?? j.status,
      j.fillPrice ?? '',
      j.exitPrice ?? '',
      j.r != null ? fixed(j.r, 3) : '',
    ]);
    const csv = [header, ...rows].map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `wickline-pump-journal-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  onClick(e) {
    const tabBtn = e.target.closest('[data-ps-tab]');
    if (tabBtn) {
      this.tab = tabBtn.dataset.psTab;
      if (this.tab === 'settings') this.fetchResearchStatus();
      this.render();
      return;
    }
    if (e.target.closest('#ps-research-update')) {
      this.triggerResearchUpdate();
      return;
    }
    if (e.target.closest('#ps-scan-now')) {
      this.runScan();
      return;
    }
    if (e.target.closest('#ps-export-csv')) {
      this.exportCsv();
      return;
    }
    if (e.target.closest('#ps-clear-journal')) {
      this.journal = [];
      this.saveJournal();
      this.render();
      return;
    }
    const row = e.target.closest('tr[data-ps-sym]');
    if (row) {
      this.onPick?.(`BINANCEF:${row.dataset.psSym}`, '1H');
    }
  }

  onChange(e) {
    const inp = e.target.closest('[data-ps-set]');
    if (!inp) return;
    const key = inp.dataset.psSet;
    const val = inp.type === 'checkbox' ? inp.checked : inp.type === 'number' ? Number(inp.value) : inp.value;
    if (inp.type === 'number' && !Number.isFinite(val)) return;
    this.settings[key] = val;
    this.saveSettings();
    if (key === 'scanEnabled') {
      if (val) this.scheduleNextScan();
      else clearTimeout(this.scanTimer);
    }
    // Recalculate plans in active signals when sizing changes
    this.signals = this.signals.map((s) => ({
      ...s,
      plan: calcPlan({
        entry: s.close,
        atr: s.atr,
        accountSize: this.settings.accountSize,
        riskPct: this.settings.riskPct,
        leverage: this.settings.leverage,
        entryTimeMs: s.signalTime,
      }),
    }));
    this.render();
  }

  async fetchResearchStatus() {
    try {
      const r = await fetch(apiUrl('api/research/status'));
      if (r.ok) {
        this.researchStatus = await r.json();
        this.render();
      }
    } catch { /* ignore */ }
  }

  async triggerResearchUpdate() {
    try {
      await fetch(apiUrl('api/research/update'), { method: 'POST', headers: { 'X-Wickline': '1' } });
      await this.fetchResearchStatus();
    } catch { /* ignore */ }
  }

  render() {
    if (this.el.hidden) return;
    this.el.querySelectorAll('[data-ps-tab]').forEach((b) => b.classList.toggle('active', b.dataset.psTab === this.tab));

    const lastStr = this.lastScanAt ? new Date(this.lastScanAt).toLocaleTimeString(locale) : '—';
    const statusHtml = `
      <div class="ps-status">
        <span>${esc(t('ps.lastScan'))}: <b>${esc(lastStr)}</b></span>
        <span>${esc(t('ps.symbols'))}: <b>${this.totalSymbols}</b></span>
        <span>${esc(t('ps.nextScan'))}: <b data-ps-next>${this.settings.scanEnabled ? fmtCountdown(this.nextScanAt) : esc(t('common.off'))}</b></span>
        ${this.scanning ? `<span>${esc(t('ps.scanning'))}</span>` : ''}
        ${this.error ? `<span class="ps-err">${esc(this.error)}</span>` : ''}
      </div>`;

    if (this.tab === 'signals') {
      const levWarn = this.settings.leverage > 5 ? `<span class="ps-warn">${esc(t('ps.levWarn'))}</span>` : '';
      const calcHtml = `
        <div class="ps-calc">
          <label>${esc(t('ps.account'))} <input type="number" min="1" step="10" data-ps-set="accountSize" value="${esc(this.settings.accountSize)}"></label>
          <label>${esc(t('ps.riskPct'))} <input type="number" min="0.1" max="100" step="0.1" data-ps-set="riskPct" value="${esc(this.settings.riskPct)}"></label>
          <label>${esc(t('ps.leverage'))} <input type="number" min="1" max="20" step="1" data-ps-set="leverage" value="${esc(this.settings.leverage)}"></label>
          ${levWarn}
        </div>`;

      const rowsHtml = this.signals.length ? `
        <div class="ps-scroll">
          <table class="ps-table">
            <thead>
              <tr>
                <th>${esc(t('common.symbol'))}</th>
                <th>${esc(t('ps.col.time'))}</th>
                <th>${esc(t('ps.col.ret24'))}</th>
                <th>${esc(t('ps.col.volX'))}</th>
                <th>${esc(t('ps.col.funding'))}</th>
                <th>${esc(t('ps.col.entry'))}</th>
                <th>${esc(t('ps.col.stop'))}</th>
                <th>${esc(t('ps.col.target'))}</th>
                <th>${esc(t('ps.col.qty'))}</th>
                <th>${esc(t('ps.col.notional'))}</th>
                <th>${esc(t('ps.col.liq'))}</th>
                <th>${esc(t('ps.col.expiry'))}</th>
                <th>${esc(t('ps.col.status'))}</th>
              </tr>
            </thead>
            <tbody>
              ${this.signals.map((s) => {
                const p = s.plan;
                const fStr = s.lastFundingRate != null ? `${fixed(s.lastFundingRate * 100, 4)}%` : '—';
                const badge = s.highFunding
                  ? `<span class="ps-badge warn">${esc(t('ps.highFunding'))}</span>`
                  : `<span class="ps-badge ok">${esc(t('ps.signalOk'))}</span>`;
                return `
                  <tr class="ps-row" data-ps-sym="${esc(s.symbol)}">
                    <td class="ps-sym">${esc(s.symbol)}</td>
                    <td>${esc(new Date(s.signalTime).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }))}</td>
                    <td class="ps-up">+${fixed(s.ret24 * 100, 2)}%</td>
                    <td>${fixed(s.volRatio, 2)}×</td>
                    <td class="${s.highFunding ? 'ps-down' : ''}">${esc(fStr)}</td>
                    <td>${esc(fmtPrice(p.entry))}</td>
                    <td class="ps-down">${esc(fmtPrice(p.stop))}</td>
                    <td class="ps-up">${esc(fmtPrice(p.target))}</td>
                    <td>${fixed(p.qty, 4)}</td>
                    <td>$${fixed(p.notional, 2)} ($${fixed(p.margin, 2)})</td>
                    <td class="${p.liqWarning ? 'ps-warn' : ''}">${esc(fmtPrice(p.liqPrice))}${p.liqWarning ? ' ⚠' : ''}</td>
                    <td data-ps-exp="${p.expiryMs}">${fmtCountdown(p.expiryMs)}</td>
                    <td>${badge}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>` : `<div class="ps-empty">${esc(t('ps.noSignals'))}</div>`;

      this.body.innerHTML = statusHtml + calcHtml + rowsHtml;
      return;
    }

    if (this.tab === 'journal') {
      const allStats = summarizeJournal(this.journal);
      const last30 = summarizeJournal(this.journal.slice(0, 30));
      const fmtStats = (label, st) => `
        <div class="ps-summary-group">
          <span class="ps-summary-title">${esc(label)}:</span>
          <span>${esc(t('ps.j.trades'))}: <b>${st.trades}</b></span>
          <span>${esc(t('ps.j.winRate'))}: <b>${st.winRate != null ? `${fixed(st.winRate, 1)}%` : '—'}</b></span>
          <span>${esc(t('ps.j.pf'))}: <b>${st.profitFactor === Infinity ? '∞' : st.profitFactor != null ? fixed(st.profitFactor, 2) : '—'}</b></span>
          <span>${esc(t('ps.j.avgR'))}: <b>${st.avgR != null ? `${fixed(st.avgR, 2)}R` : '—'}</b></span>
          <span>${esc(t('ps.j.totalR'))}: <b class="${st.totalR > 0 ? 'ps-up' : st.totalR < 0 ? 'ps-down' : ''}">${fixed(st.totalR, 2)}R</b></span>
        </div>`;

      const summaryHtml = `
        <div class="ps-summary">
          ${fmtStats(t('ps.j.all'), allStats)}
          ${fmtStats(t('ps.j.last30'), last30)}
          <span class="spacer"></span>
          <button id="ps-export-csv" class="tb-btn">${esc(t('ps.exportCsv'))}</button>
          <button id="ps-clear-journal" class="tb-btn">${esc(t('common.clear'))}</button>
        </div>`;

      const jRows = this.journal.length ? `
        <div class="ps-scroll">
          <table class="ps-table">
            <thead>
              <tr>
                <th>${esc(t('common.symbol'))}</th>
                <th>${esc(t('ps.col.time'))}</th>
                <th>${esc(t('ps.col.ret24'))}</th>
                <th>${esc(t('ps.col.volX'))}</th>
                <th>${esc(t('ps.col.entry'))}</th>
                <th>${esc(t('ps.col.stop'))}</th>
                <th>${esc(t('ps.col.target'))}</th>
                <th>${esc(t('ps.col.outcome'))}</th>
                <th>R</th>
              </tr>
            </thead>
            <tbody>
              ${this.journal.map((j) => {
                const st = j.outcome || j.status;
                const cls = st === 'TP' ? 'ok' : st === 'SL' || st === 'Skipped-funding' ? 'warn' : st === 'Open' ? 'info' : 'muted';
                return `
                  <tr class="ps-row" data-ps-sym="${esc(j.symbol)}">
                    <td class="ps-sym">${esc(j.symbol)}</td>
                    <td>${esc(new Date(j.signalTime).toLocaleString(locale))}</td>
                    <td class="ps-up">+${fixed(j.ret24 * 100, 2)}%</td>
                    <td>${fixed(j.volRatio, 2)}×</td>
                    <td>${esc(fmtPrice(j.fillPrice ?? j.plan?.entry))}</td>
                    <td>${esc(fmtPrice(j.plan?.stop))}</td>
                    <td>${esc(fmtPrice(j.plan?.target))}</td>
                    <td><span class="ps-badge ${cls}">${esc(st)}</span></td>
                    <td class="${j.r > 0 ? 'ps-up' : j.r < 0 ? 'ps-down' : ''}">${j.r != null ? `${fixed(j.r, 2)}R` : '—'}</td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>` : `<div class="ps-empty">${esc(t('ps.noJournal'))}</div>`;

      this.body.innerHTML = statusHtml + summaryHtml + jRows;
      return;
    }

    // Settings tab
    this.body.innerHTML = statusHtml + `
      <div class="ps-scroll">
        <div class="ps-settings">
          <label class="ps-set-item"><span>${esc(t('ps.set.pumpPct'))}</span><input type="number" min="1" max="500" step="1" data-ps-set="pumpPct" value="${esc(this.settings.pumpPct)}"></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.volMult'))}</span><input type="number" min="0.5" max="50" step="0.5" data-ps-set="volMult" value="${esc(this.settings.volMult)}"></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.cooldown'))}</span><input type="number" min="0" max="720" step="1" data-ps-set="cooldownHours" value="${esc(this.settings.cooldownHours)}"></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.fundingLimit'))}</span><input type="number" min="0" max="0.05" step="0.0001" data-ps-set="fundingLimit" value="${esc(this.settings.fundingLimit)}"></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.scanOn'))}</span><input type="checkbox" data-ps-set="scanEnabled" ${this.settings.scanEnabled ? 'checked' : ''}></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.notifyOn'))}</span><input type="checkbox" data-ps-set="notifyEnabled" ${this.settings.notifyEnabled ? 'checked' : ''}></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.tgOn'))}</span><input type="checkbox" data-ps-set="telegramEnabled" ${this.settings.telegramEnabled ? 'checked' : ''}></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.tgToken'))}</span><input type="password" data-ps-set="telegramToken" value="${esc(this.settings.telegramToken)}" autocomplete="off"></label>
          <label class="ps-set-item"><span>${esc(t('ps.set.tgChat'))}</span><input type="text" data-ps-set="telegramChatId" value="${esc(this.settings.telegramChatId)}" autocomplete="off"></label>
        </div>
        ${this.renderResearchStatus()}
      </div>`;
  }

  renderResearchStatus() {
    const rs = this.researchStatus;
    const banActive = rs?.banUntil && rs.banUntil > Date.now();
    const lastStr = rs?.lastUpdate ? new Date(rs.lastUpdate).toLocaleString(locale) : '—';
    const progress = rs?.running && rs.job?.phase ? ` · ${rs.job.phase} (${rs.job.done}/${rs.job.total})` : '';
    return `
      <div class="ps-summary" style="margin-top:8px">
        <div class="ps-summary-group">
          <span class="ps-summary-title">${esc(t('ps.rs.title'))}:</span>
          <span>${esc(t('ps.rs.coins'))}: <b>${rs ? rs.symbolsStored : '—'}</b></span>
          <span>${esc(t('ps.rs.rows'))}: <b>${rs ? rs.totalRows : '—'}</b></span>
          <span>${esc(t('ps.rs.last'))}: <b>${esc(lastStr)}</b>${esc(progress)}</span>
          ${rs?.errorCount ? `<span class="ps-down">${esc(t('ps.rs.errors'))}: ${rs.errorCount}</span>` : ''}
          ${banActive ? `<span class="ps-warn">${esc(t('ps.rs.banned'))}: ${esc(new Date(rs.banUntil).toLocaleTimeString(locale))}</span>` : ''}
          ${rs?.lastError && !banActive ? `<span class="ps-down">${esc(rs.lastError)}</span>` : ''}
        </div>
        <span class="spacer"></span>
        <button id="ps-research-update" class="tb-btn">${esc(rs?.running ? t('ps.rs.running') : t('ps.rs.updateNow'))}</button>
      </div>`;
  }
}
