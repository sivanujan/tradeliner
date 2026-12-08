// Binance 24h Movers side panel: shows the top gainers (Most Up) and top losers (Most Down)
// over the past 24 hours across Binance Futures perpetuals or Binance Spot USDT pairs.

import { fetchBinanceMovers } from './datafeed.js';
import { esc, formatNumber, formatVolume, smartDecimals, fixed, store } from './util.js';

const ICON_STAR = '<svg viewBox="0 0 24 24" width="15" height="15"><path d="M12 3.5l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.8l-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z" fill="currentColor"/></svg>';
const REFRESH_MS = 30_000;

/**
 * Pure ranking/filtering helper for Binance 24h movers.
 * mode: 'up' (most up), 'down' (most down), or 'both' (returns { up, down }).
 */
export function rankMovers(rows, { mode = 'up', filter = '', minVol = 0, limit = 60 } = {}) {
  const f = String(filter || '').trim().toUpperCase();
  const minV = Number(minVol) || 0;
  const filtered = (rows || []).filter((r) => {
    if (!r || !Number.isFinite(r.change)) return false;
    if (minV > 0 && (r.volume || 0) < minV) return false;
    if (f && !String(r.ticker || '').toUpperCase().includes(f) && !String(r.base || '').toUpperCase().includes(f)) return false;
    return true;
  });

  if (mode === 'both') {
    const half = Math.max(1, Math.floor(limit / 2));
    const up = filtered.filter((r) => r.change >= 0).sort((a, b) => b.change - a.change || (b.volume || 0) - (a.volume || 0)).slice(0, half);
    const down = filtered.filter((r) => r.change < 0).sort((a, b) => a.change - b.change || (b.volume || 0) - (a.volume || 0)).slice(0, half);
    return { up, down };
  }
  if (mode === 'down') {
    return [...filtered].sort((a, b) => a.change - b.change || (b.volume || 0) - (a.volume || 0)).slice(0, limit);
  }
  return [...filtered].sort((a, b) => b.change - a.change || (b.volume || 0) - (a.volume || 0)).slice(0, limit);
}

export class MoversPanel {
  /** opts: onSelect(full), onStar(full), isStarred(full) */
  constructor(panelEl, opts) {
    this.el = panelEl;
    this.opts = opts;
    this.rowsEl = panelEl.querySelector('#mv-rows');
    this.statusEl = panelEl.querySelector('#mv-status');
    this.filterEl = panelEl.querySelector('#mv-filter');
    this.marketEl = panelEl.querySelector('#mv-market');
    this.volEl = panelEl.querySelector('#mv-vol');
    this.refreshBtn = panelEl.querySelector('#mv-refresh');

    const saved = store.get('movers', {});
    this.mode = ['up', 'down', 'both'].includes(saved.mode) ? saved.mode : 'both';
    this.market = saved.market === 'BINANCE' ? 'BINANCE' : 'BINANCEF';
    this.minVol = Number.isFinite(saved.minVol) ? saved.minVol : 1_000_000;
    this.filter = '';
    this.active = null;
    this.all = [];
    this.loading = false;
    this.error = '';
    this.updatedAt = null;
    this.visible = false;
    this.timer = null;
    this.gen = 0;

    this.marketEl.value = this.market;
    this.volEl.value = String(this.minVol);
    this._syncModeButtons();

    panelEl.querySelector('.mv-modes').addEventListener('click', (e) => {
      const b = e.target.closest('[data-mv-mode]');
      if (!b) return;
      this.mode = b.dataset.mvMode;
      this._savePrefs();
      this._syncModeButtons();
      this.render();
    });

    this.marketEl.addEventListener('change', () => {
      this.market = this.marketEl.value === 'BINANCE' ? 'BINANCE' : 'BINANCEF';
      this._savePrefs();
      this.load();
    });

    this.volEl.addEventListener('change', () => {
      this.minVol = Number(this.volEl.value) || 0;
      this._savePrefs();
      this.render();
    });

    let filterTimer;
    this.filterEl.addEventListener('input', () => {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(() => {
        this.filter = this.filterEl.value;
        this.render();
      }, 100);
    });
    this.filterEl.addEventListener('keydown', (e) => e.stopPropagation());

    this.refreshBtn.addEventListener('click', () => this.load());

    this.rowsEl.addEventListener('click', (e) => {
      const row = e.target.closest('.wl-row');
      if (!row) return;
      if (e.target.closest('.wl-star')) {
        this.opts.onStar?.(row.dataset.sym);
        row.querySelector('.wl-star').classList.toggle('on', !!this.opts.isStarred?.(row.dataset.sym));
        return;
      }
      this.opts.onSelect?.(row.dataset.sym);
    });
  }

  _savePrefs() {
    store.set('movers', { mode: this.mode, market: this.market, minVol: this.minVol });
  }

  _syncModeButtons() {
    this.el.querySelectorAll('[data-mv-mode]').forEach((b) => {
      b.classList.toggle('on', b.dataset.mvMode === this.mode);
    });
  }

  setActive(full) {
    this.active = full;
    this.rowsEl.querySelectorAll('.wl-row').forEach((r) => r.classList.toggle('active', r.dataset.sym === full));
  }

  refreshStars() {
    this.rowsEl.querySelectorAll('.wl-row').forEach((r) => {
      r.querySelector('.wl-star')?.classList.toggle('on', !!this.opts.isStarred?.(r.dataset.sym));
    });
  }

  resume() {
    this.visible = true;
    if (!this.all.length || !this.updatedAt || Date.now() - this.updatedAt > REFRESH_MS) {
      this.load();
    }
    clearInterval(this.timer);
    this.timer = setInterval(() => {
      if (this.visible && !document.hidden) this.load({ silent: true });
    }, REFRESH_MS);
  }

  stop() {
    this.visible = false;
    clearInterval(this.timer);
    this.timer = null;
  }

  async load({ silent = false } = {}) {
    const gen = ++this.gen;
    if (!silent) {
      this.loading = true;
      this.error = '';
      this.refreshBtn.classList.add('spin');
      if (!this.all.length) this.render();
    }
    try {
      const rows = await fetchBinanceMovers(this.market);
      if (gen !== this.gen) return;
      this.all = rows;
      this.error = '';
      this.updatedAt = Date.now();
    } catch (e) {
      if (gen !== this.gen) return;
      this.error = e?.message || 'Failed to load Binance 24h movers';
    } finally {
      if (gen === this.gen) {
        this.loading = false;
        this.refreshBtn.classList.remove('spin');
        this.render();
      }
    }
  }

  _rowHtml(r) {
    const up = r.change >= 0;
    const dec = smartDecimals(r.price);
    const price = formatNumber(r.price, dec);
    const chg = `${up ? '+' : ''}${fixed(r.change, 2)}%`;
    const vol = r.volume ? `$${formatVolume(r.volume)} vol` : '';
    const starred = !!this.opts.isStarred?.(r.full);
    return `<div class="wl-row mv-row${r.full === this.active ? ' active' : ''}" data-sym="${esc(r.full)}">
      <div class="wl-sym">
        <b>${esc(r.ticker)}</b>
        <small>${esc(vol)}</small>
      </div>
      <div class="wl-price">${price}</div>
      <div class="wl-chg ${up ? 'up' : 'down'}">${chg}</div>
      <button class="wl-star${starred ? ' on' : ''}" title="${starred ? 'Remove from watchlist' : 'Add to watchlist'}" aria-label="Watchlist">${ICON_STAR}</button>
    </div>`;
  }

  render() {
    if (this.loading && !this.all.length) {
      this.statusEl.textContent = 'Loading Binance 24h…';
      this.rowsEl.innerHTML = '<div class="wl-empty">Loading Binance 24h movers…</div>';
      return;
    }
    if (this.error && !this.all.length) {
      this.statusEl.textContent = 'Error';
      this.rowsEl.innerHTML = `<div class="wl-empty">${esc(this.error)}</div>`;
      return;
    }

    const timeStr = this.updatedAt
      ? new Date(this.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
      : '';
    const mktLabel = this.market === 'BINANCEF' ? 'Futures' : 'Spot';

    if (this.mode === 'both') {
      const { up, down } = rankMovers(this.all, { mode: 'both', filter: this.filter, minVol: this.minVol, limit: 40 });
      this.statusEl.textContent = `${mktLabel} · ${up.length} up / ${down.length} down${timeStr ? ` · ${timeStr}` : ''}`;
      if (!up.length && !down.length) {
        this.rowsEl.innerHTML = '<div class="wl-empty">No matching coins</div>';
        return;
      }
      this.rowsEl.innerHTML =
        `<div class="mv-sec mv-sec-up">Most Up (24h)<span>${up.length}</span></div>` +
        (up.length ? up.map((r) => this._rowHtml(r)).join('') : '<div class="wl-empty">No gainers</div>') +
        `<div class="mv-sec mv-sec-down">Most Down (24h)<span>${down.length}</span></div>` +
        (down.length ? down.map((r) => this._rowHtml(r)).join('') : '<div class="wl-empty">No losers</div>');
      return;
    }

    const list = rankMovers(this.all, { mode: this.mode, filter: this.filter, minVol: this.minVol, limit: 80 });
    this.statusEl.textContent = `${mktLabel} · ${list.length} coins${timeStr ? ` · ${timeStr}` : ''}`;
    this.rowsEl.innerHTML = list.length
      ? list.map((r) => this._rowHtml(r)).join('')
      : '<div class="wl-empty">No matching coins</div>';
  }
}
