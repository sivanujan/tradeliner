// Kronos Lab UI panel: Test A (Single-Asset Direction), Test B (Cross-Sectional Ranking),
// and Test C (Volatility & Calibration) with Run/Pause/Resume, SVG charts, run comparison,
// and click-to-jump forecast overlay on the main chart.

import { apiUrl } from './env.js';
import { esc } from './util.js';

function fmtPct(v, d = 2) {
  return Number.isFinite(v) ? `${(v * 100).toFixed(d)}%` : '—';
}
function fmtNum(v, d = 2) {
  return Number.isFinite(v) ? Number(v).toFixed(d) : '—';
}
function fmtTime(sec) {
  if (!Number.isFinite(sec)) return '—';
  return new Date(sec * 1000).toISOString().slice(0, 16).replace('T', ' ');
}

function renderSvgLineChart(values, { width = 340, height = 110, color = '#38BDF8', zeroLine = null, title = '' } = {}) {
  if (!values?.length) return `<div class="kl-empty">No chart data</div>`;
  const min = Math.min(...values, zeroLine ?? Infinity);
  const max = Math.max(...values, zeroLine ?? -Infinity);
  const span = max - min || 1;
  const pad = 10;
  const w = width - pad * 2;
  const h = height - pad * 2;
  const pts = values.map((v, i) => {
    const x = pad + (values.length === 1 ? w / 2 : (i / (values.length - 1)) * w);
    const y = pad + h - ((v - min) / span) * h;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  let zeroSvg = '';
  if (zeroLine != null && zeroLine >= min && zeroLine <= max) {
    const zy = pad + h - ((zeroLine - min) / span) * h;
    zeroSvg = `<line x1="${pad}" y1="${zy.toFixed(1)}" x2="${width - pad}" y2="${zy.toFixed(1)}" stroke="rgba(255,255,255,0.2)" stroke-dasharray="3,3"/>`;
  }
  return `
    <div class="kl-chart-box">
      <div class="kl-chart-title">${esc(title)} <span>(${fmtNum(min, 3)} .. ${fmtNum(max, 3)})</span></div>
      <svg viewBox="0 0 ${width} ${height}" class="kl-svg">
        ${zeroSvg}
        <polyline fill="none" stroke="${color}" stroke-width="2" points="${pts}" />
      </svg>
    </div>`;
}

function renderSvgBars(values, { width = 340, height = 110, title = '' } = {}) {
  if (!values?.length) return `<div class="kl-empty">No chart data</div>`;
  const maxAbs = Math.max(0.05, ...values.map((v) => Math.abs(v)));
  const pad = 10;
  const w = width - pad * 2;
  const h = height - pad * 2;
  const midY = pad + h / 2;
  const bw = Math.max(2, w / values.length - 1);
  const bars = values.map((v, i) => {
    const x = pad + (i / values.length) * w;
    const bh = (Math.abs(v) / maxAbs) * (h / 2);
    const y = v >= 0 ? midY - bh : midY;
    const fill = v >= 0 ? '#2EBD85' : '#F6465D';
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, bh).toFixed(1)}" fill="${fill}" opacity="0.85"/>`;
  }).join('');
  return `
    <div class="kl-chart-box">
      <div class="kl-chart-title">${esc(title)}</div>
      <svg viewBox="0 0 ${width} ${height}" class="kl-svg">
        <line x1="${pad}" y1="${midY}" x2="${width - pad}" y2="${midY}" stroke="rgba(255,255,255,0.2)"/>
        ${bars}
      </svg>
    </div>`;
}

export class KronosLabPanel {
  constructor({ onJumpToForecast } = {}) {
    this.onJumpToForecast = onJumpToForecast || (() => {});
    this.el = document.getElementById('kronos-lab');
    this.bodyEl = document.getElementById('kl-body');
    this.models = {};
    this.checkpoints = [];
    this.runs = [];
    this.activeRun = null;
    this.pollTimer = null;

    const now = new Date();
    const toStr = now.toISOString().slice(0, 10);
    const fromStr = new Date(now.getTime() - 30 * 86400_000).toISOString().slice(0, 10);
    this.form = {
      test: 'B',
      model: 'Kronos-small',
      symbol: 'BTCUSDT',
      tf: '1h',
      lookback: 400,
      horizon: 6,
      paths: 1,
      universeN: 30,
      k: 5,
      quietPct: 20,
      fromDate: fromStr,
      toDate: toStr,
      sampleCount: 24,
    };

    document.getElementById('kl-close')?.addEventListener('click', () => this.close());
    document.getElementById('kl-max')?.addEventListener('click', () => {
      if (!this.el) return;
      const maxH = Math.max(260, window.innerHeight - 100);
      const cur = this.el.getBoundingClientRect().height;
      this.setHeight(cur > maxH - 40 ? 280 : maxH);
      window.dispatchEvent(new Event('resize'));
    });
    const handle = this.el?.querySelector('.ed-resize');
    handle?.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      const move = (ev) => this.setHeight(window.innerHeight - ev.clientY - 28);
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.dispatchEvent(new Event('resize'));
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    });
  }

  setHeight(h) {
    if (!this.el) return;
    const clamped = Math.max(160, Math.min(window.innerHeight - 90, Math.round(h)));
    this.el.style.height = `${clamped}px`;
  }

  async toggle() {
    if (!this.el) return;
    if (this.el.hidden) await this.open();
    else this.close();
  }

  async open() {
    if (!this.el) return;
    this.el.hidden = false;
    await this.loadModelsAndRuns();
    this.render();
  }

  close() {
    if (!this.el) return;
    this.el.hidden = true;
    this._stopPolling();
  }

  _stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  _startPolling(runId) {
    this._stopPolling();
    this.pollTimer = setInterval(async () => {
      if (this.el.hidden) { this._stopPolling(); return; }
      try {
        const res = await fetch(apiUrl(`/api/kronos-lab/runs/${encodeURIComponent(runId)}`), {
          headers: { 'X-Wickline': '1' },
        });
        if (!res.ok) return;
        const run = await res.json();
        this.activeRun = run;
        if (run.status !== 'running') {
          this._stopPolling();
          await this.loadRunsOnly();
        }
        this.render();
      } catch { /* ignore */ }
    }, 1000);
  }

  async loadRunsOnly() {
    try {
      const r = await fetch(apiUrl('/api/kronos-lab/runs'), { headers: { 'X-Wickline': '1' } });
      if (r.ok) this.runs = (await r.json()).runs || [];
    } catch { /* ignore */ }
  }

  async loadModelsAndRuns() {
    try {
      const [mRes, rRes] = await Promise.all([
        fetch(apiUrl('/api/kronos-lab/models'), { headers: { 'X-Wickline': '1' } }),
        fetch(apiUrl('/api/kronos-lab/runs'), { headers: { 'X-Wickline': '1' } }),
      ]);
      if (mRes.ok) {
        const mj = await mRes.json();
        this.models = mj.models || {};
        this.checkpoints = mj.checkpoints || [];
      }
      if (rRes.ok) {
        this.runs = (await rRes.json()).runs || [];
        if (!this.activeRun && this.runs.length) {
          await this.selectRun(this.runs[0].runId);
        }
      }
    } catch { /* ignore */ }
  }

  async selectRun(runId) {
    try {
      const r = await fetch(apiUrl(`/api/kronos-lab/runs/${encodeURIComponent(runId)}`), {
        headers: { 'X-Wickline': '1' },
      });
      if (r.ok) {
        this.activeRun = await r.json();
        if (this.activeRun.status === 'running') this._startPolling(runId);
        this.render();
      }
    } catch { /* ignore */ }
  }

  async startRun(resumeId = null) {
    const fromSec = Math.floor(new Date(`${this.form.fromDate}T00:00:00Z`).getTime() / 1000);
    const toSec = Math.floor(new Date(`${this.form.toDate}T23:59:59Z`).getTime() / 1000);
    const payload = resumeId ? { runId: resumeId } : {
      test: this.form.test,
      model: this.form.model,
      symbol: this.form.symbol,
      tf: this.form.tf,
      lookback: Number(this.form.lookback),
      horizon: Number(this.form.horizon),
      paths: Number(this.form.paths),
      universeN: Number(this.form.universeN),
      k: Number(this.form.k),
      quietPct: Number(this.form.quietPct),
      fromSec,
      toSec,
      sampleCount: Number(this.form.sampleCount),
    };
    const r = await fetch(apiUrl('/api/kronos-lab/runs'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) return;
    const run = await r.json();
    this.activeRun = run;
    this._startPolling(run.runId);
    this.render();
  }

  async pauseRun() {
    if (!this.activeRun) return;
    await fetch(apiUrl('/api/kronos-lab/runs/pause'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Wickline': '1' },
      body: JSON.stringify({ runId: this.activeRun.runId }),
    });
  }

  _renderMetrics(run) {
    const m = run?.metrics;
    if (!m) return '<div class="kl-empty">Run a test to inspect walk-forward metrics.</div>';
    const test = run.config.test;

    if (test === 'A') {
      const o = m.overall, h1 = m.firstHalf, h2 = m.secondHalf;
      return `
        <div class="kl-cards">
          <div class="kl-card"><b>Step-1 Dir Acc</b><span>${fmtNum(o.step1Acc, 1)}% (z=${fmtNum(o.step1Z, 2)})</span><small>H1: ${fmtNum(h1.step1Acc, 1)}% · H2: ${fmtNum(h2.step1Acc, 1)}%</small></div>
          <div class="kl-card"><b>Step-H Dir Acc</b><span>${fmtNum(o.stepHAcc, 1)}% (z=${fmtNum(o.stepHZ, 2)})</span><small>H1: ${fmtNum(h1.stepHAcc, 1)}% · H2: ${fmtNum(h2.stepHAcc, 1)}%</small></div>
          <div class="kl-card"><b>MAE vs Naive</b><span>${fmtNum(o.maeRatio, 2)}×</span><small>Kronos ${fmtNum(o.maeKronos, 2)} vs Naive ${fmtNum(o.maeNaive, 2)}</small></div>
          <div class="kl-card"><b>PF (Gross / Net)</b><span>${fmtNum(o.gross.pf, 2)} / ${fmtNum(o.net.pf, 2)}</span><small>Win ${fmtPct(o.net.winRate / 100, 1)} · Avg ${fmtPct(o.net.avgReturn, 3)}</small></div>
          <div class="kl-card"><b>|Pred| &gt; k·ATR Net PF</b><span>${fmtNum(o.filteredNet.pf, 2)} (n=${o.filteredNet.count})</span><small>Baselines PF — Long: ${fmtNum(o.baselines.alwaysLongNet.pf, 2)}, Mom: ${fmtNum(o.baselines.momentumNet.pf, 2)}, Rand: ${fmtNum(o.baselines.randomNet.pf, 2)}</small></div>
        </div>`;
    }

    if (test === 'B') {
      const o = m.overall, h1 = m.firstHalf, h2 = m.secondHalf;
      const badge = m.pass
        ? '<span class="kl-badge pass">PASS</span>'
        : '<span class="kl-badge fail">FAIL</span>';
      return `
        <div class="kl-cards">
          <div class="kl-card"><b>Verdict ${badge}</b><span>Mean RankIC: ${fmtNum(o.meanIc, 4)} (t=${fmtNum(o.tStat, 2)})</span><small>${fmtNum(o.pctPositiveIc, 1)}% positive · n=${o.count} rebalances</small></div>
          <div class="kl-card"><b>Half 1 / Half 2 IC</b><span>H1: ${fmtNum(h1.meanIc, 4)} (t=${fmtNum(h1.tStat, 2)})</span><small>H2: ${fmtNum(h2.meanIc, 4)} (t=${fmtNum(h2.tStat, 2)})</small></div>
          <div class="kl-card"><b>Long-Short (Top/Bot k)</b><span>PF ${fmtNum(o.longShort.pf, 2)} · Ret ${fmtPct(o.longShort.totalReturn, 2)}</span><small>H1 PF ${fmtNum(h1.longShort.pf, 2)} · H2 PF ${fmtNum(h2.longShort.pf, 2)} · DD ${fmtPct(o.longShort.maxDd, 1)} · Turn ${fmtNum(o.longShort.avgTurnover, 2)}</small></div>
          <div class="kl-card"><b>Long-Only vs EW</b><span>Top-k: ${fmtPct(o.longOnly.totalReturn, 2)} (PF ${fmtNum(o.longOnly.pf, 2)})</span><small>Univ EW: ${fmtPct(o.equalWeight.totalReturn, 2)} (PF ${fmtNum(o.equalWeight.pf, 2)})</small></div>
          <div class="kl-card"><b>Baselines (IC / PF)</b><span>Mom: ${fmtNum(o.baselines.momentum.meanIc, 3)} / ${fmtNum(o.baselines.momentum.longShortPf, 2)}</span><small>Rev: ${fmtNum(o.baselines.reversal.meanIc, 3)} / ${fmtNum(o.baselines.reversal.longShortPf, 2)} · Rand: ${fmtNum(o.baselines.random.meanIc, 3)} / ${fmtNum(o.baselines.random.longShortPf, 2)}</small></div>
        </div>
        <div class="kl-charts">
          ${renderSvgLineChart(o.longShort.equityCurve, { title: 'Long-Short Equity Curve', color: '#2EBD85', zeroLine: 1 })}
          ${renderSvgBars(o.icSeries.map((x) => x.ic), { title: 'RankIC per Rebalance' })}
        </div>`;
    }

    if (test === 'D') {
      const o = m.overall, h1 = m.firstHalf, h2 = m.secondHalf;
      const badge = m.pass
        ? '<span class="kl-badge pass">PASS</span>'
        : '<span class="kl-badge fail">FAIL</span>';
      const featText = (m.topFeatures || []).map((f) => `${f.name}:${f.weight >= 0 ? '+' : ''}${fmtNum(f.weight, 2)}`).join(' · ');
      const liveText = m.liveSignal
        ? `${m.liveSignal.dir > 0 ? 'LONG' : 'SHORT'} (${m.liveSignal.setupType}) · Prob ${fmtPct(m.liveSignal.metaProb, 1)} · ${m.liveSignal.recommended ? 'TAKE' : 'SKIP'}`
        : 'No active setup on newest bar';
      return `
        <div class="kl-cards">
          <div class="kl-card"><b>Verdict ${badge}</b><span>Meta PF ${fmtNum(o.meta.pf, 2)} vs Base ${fmtNum(o.base.pf, 2)}</span><small>Taken ${o.meta.count} · Skipped ${o.skipped} · Win ${fmtNum(o.meta.winRate, 1)}%</small></div>
          <div class="kl-card"><b>Half 1 / Half 2 Meta PF</b><span>H1: ${fmtNum(h1.meta.pf, 2)} (n=${h1.meta.count})</span><small>H2: ${fmtNum(h2.meta.pf, 2)} (n=${h2.meta.count})</small></div>
          <div class="kl-card"><b>Meta Net Return &amp; DD</b><span>Ret ${fmtPct(o.meta.totalReturn, 2)} · DD ${fmtPct(o.meta.maxDd, 1)}</span><small>Base Ret ${fmtPct(o.base.totalReturn, 2)} (after 0.14% costs + funding)</small></div>
          <div class="kl-card"><b>Live Bar Check</b><span>${esc(liveText)}</span><small>${esc(featText || 'Waiting for setups')}</small></div>
        </div>
        <div class="kl-charts">
          ${renderSvgLineChart(o.meta.equityCurve, { title: 'Meta-Filtered Equity Curve (After Costs)', color: '#2EBD85', zeroLine: 1 })}
        </div>`;
    }

    // Test C
    const o = m.overall, h1 = m.firstHalf, h2 = m.secondHalf;
    const calOk = o.calibrationPct != null && o.calibrationPct >= 65 && o.calibrationPct <= 95;
    return `
      <div class="kl-cards">
        <div class="kl-card"><b>Vol Spearman Corr</b><span>Range: ${fmtNum(o.corrRange, 3)} · |Ret|: ${fmtNum(o.corrAbsRet, 3)}</span><small>H1: ${fmtNum(h1.corrRange, 3)} · H2: ${fmtNum(h2.corrRange, 3)}</small></div>
        <div class="kl-card"><b>Baseline Vol Corr</b><span>ATR: ${fmtNum(o.atrCorrRange, 3)}</span><small>Rolling Vol: ${fmtNum(o.rollingCorrRange, 3)}</small></div>
        <div class="kl-card"><b>P10–P90 Calibration ${o.calibrationPct != null ? `<span class="kl-badge ${calOk ? 'pass' : 'fail'}">${fmtNum(o.calibrationPct, 1)}%</span>` : ''}</b><span>${o.calibrationPct != null ? `${fmtNum(o.calibrationPct, 1)}% inside P10–P90` : 'Requires paths > 1'}</span><small>Target ~80% · n=${o.calibrationCount}</small></div>
        <div class="kl-card"><b>Donchian Quiet Filter</b><span>Base PF ${fmtNum(o.quietFilter.basePf, 2)} → ${fmtNum(o.quietFilter.filteredPf, 2)}</span><small>Skipped ${o.quietFilter.skipped}/${o.quietFilter.total} quiet signals</small></div>
        <div class="kl-card"><b>Donchian Vol-Scaled</b><span>Base PF ${fmtNum(o.volScaled.basePf, 2)} → ${fmtNum(o.volScaled.scaledPf, 2)}</span><small>Inverse predicted-vol sizing</small></div>
      </div>`;
  }

  render() {
    if (!this.bodyEl) return;
    const modelOpts = [
      ...Object.keys(this.models).map((k) => `<option value="${esc(k)}" ${this.form.model === k ? 'selected' : ''}>${esc(this.models[k].label || k)}</option>`),
      ...this.checkpoints.map((c) => `<option value="${esc(c.id)}" ${this.form.model === c.id ? 'selected' : ''}>Checkpoint: ${esc(c.name)}${c.testAfter ? ` (test > ${esc(c.testAfter)})` : ''}</option>`),
    ].join('');

    const run = this.activeRun;
    const prog = run?.progress || { done: 0, total: 0, etaSec: null };
    const pct = prog.total > 0 ? Math.round((prog.done / prog.total) * 100) : 0;

    this.bodyEl.innerHTML = `
      <div class="kl-controls">
        <label>Test
          <select data-kl="test">
            <option value="D" ${this.form.test === 'D' ? 'selected' : ''}>D: Meta-Signal Engine (15m/30m + Funding + BTC-RS)</option>
            <option value="A" ${this.form.test === 'A' ? 'selected' : ''}>A: Single-Asset Direction</option>
            <option value="B" ${this.form.test === 'B' ? 'selected' : ''}>B: Cross-Sectional Ranking</option>
            <option value="C" ${this.form.test === 'C' ? 'selected' : ''}>C: Volatility & Calibration</option>
          </select>
        </label>
        <label>Model <select data-kl="model">${modelOpts}</select></label>
        <label>Symbol <input data-kl="symbol" value="${esc(this.form.symbol)}" size="10"></label>
        <label>TF
          <select data-kl="tf">
            ${['15m', '30m', '1h', '4h', '1D'].map((tf) => `<option value="${tf}" ${this.form.tf === tf ? 'selected' : ''}>${tf}</option>`).join('')}
          </select>
        </label>
        <label>Lookback <input type="number" data-kl="lookback" value="${this.form.lookback}" min="20" max="2048" style="width:68px"></label>
        <label>Horizon <input type="number" data-kl="horizon" value="${this.form.horizon}" min="1" max="48" style="width:52px"></label>
        <label>Paths <input type="number" data-kl="paths" value="${this.form.paths}" min="1" max="50" style="width:52px"></label>
        <label>Univ N <input type="number" data-kl="universeN" value="${this.form.universeN}" min="2" max="100" style="width:52px"></label>
        <label>k <input type="number" step="0.1" data-kl="k" value="${this.form.k}" min="0" max="50" style="width:52px"></label>
        <label>Quiet % <input type="number" data-kl="quietPct" value="${this.form.quietPct}" min="5" max="80" style="width:52px"></label>
        <label>From <input type="date" data-kl="fromDate" value="${this.form.fromDate}"></label>
        <label>To <input type="date" data-kl="toDate" value="${this.form.toDate}"></label>
        <label>Samples <input type="number" data-kl="sampleCount" value="${this.form.sampleCount}" min="2" max="500" style="width:56px"></label>
        <div class="kl-btns">
          <button type="button" class="btn-primary" data-kl-act="run">Run</button>
          <button type="button" class="tb-btn" data-kl-act="pause" ${run?.status === 'running' ? '' : 'disabled'}>Pause</button>
          <button type="button" class="tb-btn" data-kl-act="resume" ${run?.status === 'paused' ? '' : 'disabled'}>Resume</button>
        </div>
      </div>
      ${run ? `
        <div class="kl-progress">
          <span>Run <b>${esc(run.runId)}</b> · Status: <b>${esc(run.status)}</b> · ${prog.done}/${prog.total} (${pct}%) ${prog.etaSec != null ? `· ETA ${prog.etaSec}s` : ''} ${run.device ? `· ${esc(run.device)}` : ''} ${run.loadTimeMs ? `(load ${run.loadTimeMs}ms)` : ''}</span>
          ${run.error ? `<span class="kl-err">${esc(run.error)}</span>` : ''}
          <div class="kl-pbar"><i style="width:${pct}%"></i></div>
        </div>
      ` : ''}
      <div class="kl-results">${this._renderMetrics(run)}</div>
      <div class="kl-split">
        <div class="kl-table-wrap">
          <div class="kl-sec-title">Saved Runs (Compare)</div>
          <table class="kl-table">
            <thead><tr><th>Run</th><th>Test</th><th>Model</th><th>TF</th><th>Win</th><th>Status</th><th>Key Metric</th></tr></thead>
            <tbody>
              ${this.runs.map((r) => {
                const km = r.metrics?.overall
                  ? (r.config.test === 'B' ? `IC ${fmtNum(r.metrics.overall.meanIc, 3)} / PF ${fmtNum(r.metrics.overall.longShort?.pf, 2)}`
                    : r.config.test === 'A' ? `Acc ${fmtNum(r.metrics.overall.stepHAcc, 1)}% / PF ${fmtNum(r.metrics.overall.net?.pf, 2)}`
                    : r.config.test === 'D' ? `Meta PF ${fmtNum(r.metrics.overall.meta?.pf, 2)} (n=${r.metrics.overall.meta?.count ?? 0})`
                    : `Corr ${fmtNum(r.metrics.overall.corrRange, 3)}`)
                  : '—';
                return `<tr data-kl-run="${esc(r.runId)}" class="${r.runId === run?.runId ? 'on' : ''}">
                  <td>${esc(r.runId.slice(-8))}</td><td>${esc(r.config.test)}</td><td>${esc(r.config.model)}</td>
                  <td>${esc(r.config.tf)}</td><td>${r.progress?.done ?? 0}</td><td>${esc(r.status)}</td><td>${km}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
        <div class="kl-table-wrap">
          <div class="kl-sec-title">Sample Forecasts (click to jump & overlay on chart)</div>
          <table class="kl-table">
            <thead><tr><th>Time (UTC)</th><th>Symbol</th><th>Last Close</th><th>Pred Step-H</th></tr></thead>
            <tbody>
              ${(run?.samples || []).slice(0, 50).map((s, idx) => {
                const pEnd = s.bands ? s.bands[s.bands.length - 1]?.p50 : s.predictions?.[s.predictions.length - 1]?.close;
                return `<tr data-kl-sample="${idx}"><td>${fmtTime(s.t)}</td><td>${esc(s.symbol)}</td><td>${fmtNum(s.lastClose, 2)}</td><td>${fmtNum(pEnd, 2)}</td></tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      </div>`;

    for (const el of this.bodyEl.querySelectorAll('[data-kl]')) {
      el.addEventListener('change', (e) => {
        this.form[el.dataset.kl] = e.target.value;
      });
    }
    this.bodyEl.querySelector('[data-kl-act="run"]')?.addEventListener('click', () => this.startRun());
    this.bodyEl.querySelector('[data-kl-act="pause"]')?.addEventListener('click', () => this.pauseRun());
    this.bodyEl.querySelector('[data-kl-act="resume"]')?.addEventListener('click', () => this.activeRun && this.startRun(this.activeRun.runId));
    for (const tr of this.bodyEl.querySelectorAll('[data-kl-run]')) {
      tr.addEventListener('click', () => this.selectRun(tr.dataset.klRun));
    }
    for (const tr of this.bodyEl.querySelectorAll('[data-kl-sample]')) {
      tr.addEventListener('click', () => {
        const s = this.activeRun?.samples?.[Number(tr.dataset.klSample)];
        if (s) this.onJumpToForecast(s);
      });
    }
  }
}
