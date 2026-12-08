// Kronos forecast controller for a single ChartView cell.
// Handles single-path and 20-path (P10-P90 fan + P50 median) forecasts,
// 1m/15m/1h/4h/1D support, history backfilling, status polling, and non-piling live updates.

import { apiUrl } from './env.js';
import {
  KRONOS_LOOKBACK,
  KRONOS_MODEL_ID,
  KRONOS_MULTI_PATHS,
  horizonLabelTa,
  isSupportedForecastMarket,
  parseMarketSymbol,
  prepareForecastCandles,
  validateForecastOutput,
} from './kronos-candles.js';

function formatDataTimestamp(utcSec, tzOffset = 0) {
  if (!Number.isFinite(utcSec) || utcSec <= 0) return '';
  const d = new Date((utcSec + tzOffset) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export class ForecastController {
  constructor(view, { onRender, onStatus } = {}) {
    this.view = view;
    this.onRender = onRender || (() => {});
    this.onStatus = onStatus || (() => {});

    this.gen = 0;
    this.mode = 'single'; // 'single' | 'multi'
    this.visible = false;
    this.autoUpdate = false;
    this.loading = false;
    this.pendingAutoRefresh = false;
    this.statusStage = 'idle';
    this.statusText = '';
    this.summaryText = '';
    this.dataTimeText = '';
    this.errorText = '';
    this.fixText = '';

    this.lastResult = null;
    this.cache = new Map();
    this.inflight = new Map();
    this.pollTimer = null;
  }

  getState() {
    return {
      mode: this.mode,
      visible: this.visible,
      autoUpdate: this.autoUpdate,
      loading: this.loading,
      stage: this.statusStage,
      statusText: this.statusText,
      summaryText: this.summaryText,
      dataTimeText: this.dataTimeText,
      errorText: this.errorText,
      fixText: this.fixText,
      result: this.lastResult,
    };
  }

  setAutoUpdate(on) {
    this.autoUpdate = !!on;
    if (!this.autoUpdate) this.pendingAutoRefresh = false;
    this.onStatus(this.getState());
  }

  setMode(nextMode) {
    const m = nextMode === 'multi' ? 'multi' : 'single';
    if (m === this.mode) return;
    this.mode = m;
    this.gen++;
    this._stopPolling();
    this.loading = false;
    this.pendingAutoRefresh = false;
    this.lastResult = null;
    this.summaryText = '';
    this.dataTimeText = '';
    this.errorText = '';
    this.fixText = '';
    this.onRender({ mode: this.mode, candles: [], bands: [] });
    this.onStatus(this.getState());
    if (this.visible) {
      this.run();
    }
  }

  hide() {
    this.gen++;
    this._stopPolling();
    this.visible = false;
    this.loading = false;
    this.pendingAutoRefresh = false;
    this.statusStage = 'idle';
    this.statusText = '';
    this.summaryText = '';
    this.dataTimeText = '';
    this.errorText = '';
    this.fixText = '';
    this.lastResult = null;
    this.onRender({ mode: this.mode, candles: [], bands: [] });
    this.onStatus(this.getState());
  }

  /** Called when symbol or timeframe changes on this ChartView. */
  resetForMarketChange() {
    this.hide();
  }

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _startPolling(reqGen) {
    this._stopPolling();
    this.pollTimer = setInterval(async () => {
      if (this.view.destroyed || reqGen !== this.gen || !this.loading) {
        this._stopPolling();
        return;
      }
      try {
        const res = await fetch(apiUrl('/api/forecast/status'), {
          headers: { 'X-Wickline': '1' },
        });
        if (!res.ok) return;
        const st = await res.json();
        if (reqGen !== this.gen || !this.loading) return;
        if (st.stage && st.message) {
          this.statusStage = st.stage;
          this.statusText = st.message;
          this.onStatus(this.getState());
        }
      } catch {
        // Ignore transient status poll errors
      }
    }, 700);
  }

  /**
   * Ensures at least `KRONOS_LOOKBACK` completed candles are available on the view,
   * fetching older bars via Wickline's history pathway / Binance Futures feed if needed.
   */
  async _ensureHistory(reqGen, market) {
    const tzOffset = this.view.meta?.tzOffset || 0;
    let prep = prepareForecastCandles(this.view.bars, {
      tf: market.tfId,
      tzOffset,
      required: KRONOS_LOOKBACK,
    });

    let attempts = 0;
    while (!prep.ok && this.view.feed?.canLoadMore && attempts < 3) {
      if (this.view.destroyed || reqGen !== this.gen) return null;
      attempts++;
      const added = await this.view.loadOlder();
      if (!added) break;
      prep = prepareForecastCandles(this.view.bars, {
        tf: market.tfId,
        tzOffset: this.view.meta?.tzOffset || 0,
        required: KRONOS_LOOKBACK,
      });
    }
    return prep;
  }

  _applyResult(result, market) {
    const tzOffset = this.view.meta?.tzOffset || 0;
    this.loading = false;
    this.statusStage = 'ready';
    this.statusText = `${market.ticker} · ${market.tfId.toUpperCase()} · ${this.mode === 'multi' ? 'Multi-Path (20)' : 'Single Path'}`;
    this.dataTimeText = `Data time: ${formatDataTimestamp(result.lastCompletedTime, tzOffset)}`;
    this.errorText = '';
    this.fixText = '';
    this.lastResult = result;

    if (this.mode === 'multi' && Array.isArray(result.bands)) {
      const s = result.summary;
      this.summaryText = s
        ? `${horizonLabelTa(market.tfId)}: Above ${s.above}/${s.total} · Below ${s.below}/${s.total} · Equal ${s.equal}/${s.total}`
        : '';
      const chartBands = result.bands.map((b) => ({
        time: b.time + tzOffset,
        p10: b.p10,
        p50: b.p50,
        p90: b.p90,
      }));
      this.onRender({ mode: 'multi', candles: [], bands: chartBands });
    } else {
      this.summaryText = '';
      const chartBars = (result.predictions || []).map((p) => ({
        time: p.time + tzOffset,
        open: p.open,
        high: p.high,
        low: p.low,
        close: p.close,
      }));
      this.onRender({ mode: 'single', candles: chartBars, bands: [] });
    }
    this.onStatus(this.getState());
  }

  /**
   * Runs a forecast for the view's current symbol, timeframe, and mode.
   */
  async run({ auto = false } = {}) {
    const fullSymbol = this.view.state.symbol;
    const tf = this.view.state.tf;
    const market = isSupportedForecastMarket(fullSymbol, tf);

    if (!market.ok) {
      const parsed = parseMarketSymbol(fullSymbol);
      const canSwitchPerp = parsed.source === 'BINANCE' && /^[A-Z0-9]{2,20}USDT$/.test(parsed.ticker);
      this.visible = true;
      this.loading = false;
      this.pendingAutoRefresh = false;
      this.statusStage = 'unsupported';
      this.statusText = `Current: ${fullSymbol} · ${tf}`;
      this.summaryText = '';
      this.dataTimeText = '';
      this.errorText = market.message;
      this.fixText = canSwitchPerp ? `SWITCH_PERP:BINANCEF:${parsed.ticker}` : '';
      this.lastResult = null;
      this.onRender({ mode: this.mode, candles: [], bands: [] });
      this.onStatus(this.getState());
      return null;
    }

    if (!this.view.bars.length) {
      this.visible = true;
      this.loading = false;
      this.statusStage = 'error';
      this.errorText = 'Chart data is still loading. Please try again in a moment.';
      this.fixText = '';
      this.onStatus(this.getState());
      return null;
    }

    const reqGen = ++this.gen;
    const reqSymbol = fullSymbol;
    const reqTf = tf;
    const reqMode = this.mode;
    const numPaths = reqMode === 'multi' ? KRONOS_MULTI_PATHS : 1;

    this.visible = true;
    this.loading = true;
    this.errorText = '';
    this.fixText = '';
    this.statusStage = 'preparing';
    this.statusText = auto
      ? 'Updating forecast for new candle...'
      : 'Checking historical data...';
    this.onStatus(this.getState());

    let prep;
    try {
      prep = await this._ensureHistory(reqGen, market);
    } catch (err) {
      if (this.view.destroyed || reqGen !== this.gen) return null;
      this.loading = false;
      this.statusStage = 'error';
      this.statusText = '';
      this.errorText = `Failed to load historical data: ${err?.message || err}`;
      this.fixText = '';
      this.onRender({ mode: reqMode, candles: [], bands: [] });
      this.onStatus(this.getState());
      return null;
    }
    if (!prep || this.view.destroyed || reqGen !== this.gen || this.view.state.symbol !== reqSymbol || this.view.state.tf !== reqTf || this.mode !== reqMode) {
      return null;
    }

    if (!prep.ok) {
      this.loading = false;
      this.statusStage = 'error';
      this.statusText = '';
      this.summaryText = '';
      this.dataTimeText = '';
      this.errorText = prep.reason;
      this.fixText = '';
      this.onRender({ mode: reqMode, candles: [], bands: [] });
      this.onStatus(this.getState());
      return null;
    }

    const cacheKey = `${market.symbol}|${market.tfId}|${reqMode}|${numPaths}|${KRONOS_MODEL_ID}|${prep.lastCompletedTime}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      this._applyResult(cached, market);
      return cached;
    }

    if (this.inflight.has(cacheKey)) {
      return this.inflight.get(cacheKey);
    }

    this.statusStage = 'predicting';
    this.statusText = reqMode === 'multi' ? `Generating sample paths (0/${numPaths})...` : 'Generating forecast...';
    this.onStatus(this.getState());
    this._startPolling(reqGen);

    const requestPromise = (async () => {
      try {
        const res = await fetch(apiUrl('/api/forecast'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Wickline': '1',
          },
          body: JSON.stringify({
            symbol: market.symbol,
            tf: market.tfId,
            mode: reqMode,
            candles: prep.candles,
          }),
        });
        const body = await res.json().catch(() => null);

        if (this.view.destroyed || reqGen !== this.gen || this.view.state.symbol !== reqSymbol || this.view.state.tf !== reqTf || this.mode !== reqMode) {
          return null;
        }

        if (!res.ok) {
          this.loading = false;
          this.statusStage = 'error';
          this.statusText = '';
          this.errorText = body?.error || `HTTP ${res.status}`;
          this.fixText = body?.fix || '';
          this.onRender({ mode: reqMode, candles: [], bands: [] });
          this.onStatus(this.getState());
          return null;
        }

        if (reqMode === 'single') {
          const valid = validateForecastOutput(body?.predictions, {
            lastCompletedTime: prep.lastCompletedTime,
            tfSec: prep.tfSec,
          });
          if (!valid.ok) {
            this.loading = false;
            this.statusStage = 'error';
            this.statusText = '';
            this.errorText = `Invalid forecast output: ${valid.error}`;
            this.fixText = '';
            this.onRender({ mode: reqMode, candles: [], bands: [] });
            this.onStatus(this.getState());
            return null;
          }
        } else if (!Array.isArray(body?.bands) || body.bands.length !== 6) {
          this.loading = false;
          this.statusStage = 'error';
          this.statusText = '';
          this.errorText = 'Invalid multi-path forecast output.';
          this.fixText = '';
          this.onRender({ mode: reqMode, candles: [], bands: [] });
          this.onStatus(this.getState());
          return null;
        }

        const result = { ...body };
        if (this.cache.size >= 30) {
          this.cache.delete(this.cache.keys().next().value);
        }
        this.cache.set(cacheKey, result);
        this._applyResult(result, market);
        return result;
      } catch (err) {
        if (this.view.destroyed || reqGen !== this.gen || this.view.state.symbol !== reqSymbol || this.view.state.tf !== reqTf || this.mode !== reqMode) {
          return null;
        }
        this.loading = false;
        this.statusStage = 'error';
        this.statusText = '';
        this.errorText = `Unable to reach Tradeliner server: ${err.message}`;
        this.fixText = 'Check that the Tradeliner Node server (npm start) is running.';
        this.onRender({ mode: reqMode, candles: [], bands: [] });
        this.onStatus(this.getState());
        return null;
      } finally {
        this._stopPolling();
        this.inflight.delete(cacheKey);
        if (this.pendingAutoRefresh && !this.view.destroyed && this.autoUpdate && this.visible) {
          this.pendingAutoRefresh = false;
          queueMicrotask(() => this.onCandleUpdate());
        }
      }
    })();

    this.inflight.set(cacheKey, requestPromise);
    return requestPromise;
  }

  /**
   * Called on live candle updates (from ChartView.flush).
   * Never piles up requests while one is already running; marks pendingAutoRefresh instead.
   */
  onCandleUpdate() {
    if (!this.autoUpdate || !this.visible) return;
    const market = isSupportedForecastMarket(this.view.state.symbol, this.view.state.tf);
    if (!market.ok) return;

    const tzOffset = this.view.meta?.tzOffset || 0;
    const prep = prepareForecastCandles(this.view.bars, {
      tf: market.tfId,
      tzOffset,
      required: KRONOS_LOOKBACK,
    });
    if (!prep.ok) return;

    const prevTime = this.lastResult?.lastCompletedTime ?? 0;
    if (prep.lastCompletedTime > prevTime) {
      if (this.loading) {
        this.pendingAutoRefresh = true;
        return;
      }
      this.run({ auto: true });
    }
  }
}
