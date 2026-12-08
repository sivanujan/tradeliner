// Drawing tools, implemented as a Lightweight Charts series primitive.
// Points are stored as { time, price } so drawings survive zooming, scrolling,
// history loading and chart-type changes. Saved per symbol in localStorage.

import { t } from './i18n.js';
import { fixed, store as settings } from './util.js';
import { STROKE_TOOLS, strokeOf } from './stroke.js';
import { activeLevels, fibOf, labelText, levelPrice } from './fib.js';
import { LABEL_TOOLS, labelPosDefault } from './point-editor.js';

export const TOOLS = {
  cursor: { label: t('draw.tool.cursor'), points: 0 },
  trend: { label: t('draw.tool.trend'), points: 2, color: '#4FA3F7' },
  ray: { label: t('draw.tool.ray'), points: 2, color: '#4FA3F7' },
  infoline: { label: 'Info line', points: 2, color: '#4FA3F7' },
  extended: { label: t('draw.tool.extended'), points: 2, color: '#4FA3F7' },
  trendangle: { label: 'Trend angle', points: 2, color: '#4FA3F7' },
  arrow: { label: t('draw.tool.arrow'), points: 2, color: '#EC5246' },
  hline: { label: t('draw.tool.hline'), points: 1, color: '#FF9800' },
  hray: { label: t('draw.tool.hray'), points: 1, color: '#FF9800' },
  vline: { label: t('draw.tool.vline'), points: 1, color: '#8E8A82' },
  crossline: { label: 'Crossline', points: 1, color: '#4FA3F7' },
  rect: { label: t('draw.tool.rect'), points: 2, color: '#9C27B0' },
  rotrect: { label: 'Rotated rectangle', points: 3, color: '#9C27B0' },
  path: { label: 'Path', points: Infinity, color: '#4FA3F7' },
  circle: { label: 'Circle', points: 2, color: '#9C27B0' },
  ellipse: { label: 'Ellipse', points: 3, color: '#9C27B0' },
  polyline: { label: 'Polyline', points: Infinity, color: '#4FA3F7' },
  triangle: { label: 'Triangle', points: 3, color: '#9C27B0' },
  arc: { label: 'Arc', points: 3, color: '#4FA3F7' },
  curve: { label: 'Curve', points: 3, color: '#4FA3F7' },
  doublecurve: { label: 'Double curve', points: 4, color: '#4FA3F7' },
  brush: { label: 'Brush', points: 0, freehand: true, color: '#4FA3F7' },
  highlighter: { label: 'Highlighter', points: 0, freehand: true, color: '#FFEB3B' },
  arrowmarker: { label: 'Arrow marker', points: 2, color: '#4FA3F7' },
  channel: { label: t('draw.tool.channel'), points: 3, color: '#4FA3F7' },
  regtrend: { label: 'Regression trend', points: 2, color: '#4FA3F7' },
  flatchannel: { label: 'Flat top/bottom', points: 3, color: '#4FA3F7' },
  disjoint: { label: 'Disjoint channel', points: 3, color: '#4FA3F7' },
  pitchfork: { label: 'Pitchfork', points: 3, color: '#4FA3F7' },
  schiff: { label: 'Schiff pitchfork', points: 3, color: '#4FA3F7' },
  modschiff: { label: 'Modified Schiff pitchfork', points: 3, color: '#4FA3F7' },
  insidepitchfork: { label: 'Inside pitchfork', points: 3, color: '#4FA3F7' },
  text: { label: t('draw.tool.text'), points: 1, color: '#D9D5CD' },
  fib: { label: t('draw.tool.fib'), points: 2, color: '#8E8A82' },
  fibext: { label: 'Trend-based fib extension', points: 3, color: '#4FA3F7' },
  fibchannel: { label: 'Fib channel', points: 3, color: '#4FA3F7' },
  fibtimezone: { label: 'Fib time zone', points: 2, color: '#4FA3F7' },
  fibfan: { label: 'Fib speed resistance fan', points: 2, color: '#4FA3F7' },
  trendfibtime: { label: 'Trend-based fib time', points: 3, color: '#4FA3F7' },
  fibcircles: { label: 'Fib circles', points: 2, color: '#4FA3F7' },
  fibspiral: { label: 'Fib spiral', points: 2, color: '#4FA3F7' },
  fibarcs: { label: 'Fib speed resistance arcs', points: 2, color: '#4FA3F7' },
  fibwedge: { label: 'Fib wedge', points: 3, color: '#4FA3F7' },
  pitchfan: { label: 'Pitchfan', points: 3, color: '#4FA3F7' },
  gannbox: { label: 'Gann box', points: 2, color: '#4FA3F7' },
  gannsquarefixed: { label: 'Gann square fixed', points: 2, color: '#4FA3F7' },
  gannsquare: { label: 'Gann square', points: 2, color: '#4FA3F7' },
  gannfan: { label: 'Gann fan', points: 2, color: '#4FA3F7' },
  measure: { label: t('draw.tool.measure'), points: 2, color: '#4FA3F7' },
  long: { label: t('draw.tool.long'), points: 2, color: '#34B886' },
  short: { label: t('draw.tool.short'), points: 2, color: '#EC5246' },
  avwap: { label: t('draw.tool.avwap'), points: 1, color: '#E040FB' },
  arrowUp: { label: t('draw.tool.arrowUp'), points: 1, color: '#34B886', symbol: true },
  arrowDown: { label: t('draw.tool.arrowDown'), points: 1, color: '#EC5246', symbol: true },
};

/** Arrow symbols with an optional label; `size` is the label's font size in px and scales the arrow. */
export const SYMBOL_SIZE = { min: 8, max: 64, default: 14 };
export const isSymbol = (type) => !!TOOLS[type]?.symbol;

/**
 * Anchored VWAP: from the bar at index `from` on, the running average of each bar's typical price
 * (high + low + close) / 3 weighted by its volume. Bars without volume (forex, indices) all count
 * the same, so it's still a useful average there. Returns one value per bar from `from` on.
 */
export function anchoredVwap(bars, from) {
  const out = [];
  if (from < 0 || from >= bars.length) return out;
  const anyVolume = bars.slice(from).some((b) => b.volume > 0);
  let pv = 0, v = 0;
  for (let i = from; i < bars.length; i++) {
    const b = bars[i];
    const w = anyVolume ? (b.volume > 0 ? b.volume : 0) : 1;
    pv += ((b.high + b.low + b.close) / 3) * w;
    v += w;
    out.push(v > 0 ? pv / v : (b.high + b.low + b.close) / 3);
  }
  return out;
}

/** Magnet: off, weak (snaps to a bar's open/high/low/close when the pointer is near) or strong (always). */
export const MAGNET_MODES = ['off', 'weak', 'strong'];
const MAGNET_PX = 14;

/** Two-point line tools: holding Shift while placing or dragging one makes it horizontal (0°). */
const LINE_TOOLS = new Set(['trend', 'ray', 'infoline', 'extended', 'trendangle', 'arrow', 'channel', 'regtrend', 'flatchannel', 'disjoint']);

export const DRAW_COLORS = ['#4FA3F7', '#00BCD4', '#34B886', '#FFEB3B', '#FF9800', '#EC5246', '#E040FB', '#D9D5CD'];

const HIT_PX = 6;
const HANDLE_PX = 8;

function rgba(hex, a) {
  if (!hex?.startsWith('#')) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Extends the segment p1→p2 far past p2 (and past p1 when both is true); the canvas clips it. */
function extend(x1, y1, x2, y2, both) {
  const len = Math.hypot(x2 - x1, y2 - y1) || 1;
  const k = 5000 / len;
  const ex = [x2 + (x2 - x1) * k, y2 + (y2 - y1) * k];
  const sx = both ? [x1 - (x2 - x1) * k, y1 - (y2 - y1) * k] : [x1, y1];
  return [sx[0], sx[1], ex[0], ex[1]];
}

const store = {
  load(key) {
    try { return JSON.parse(localStorage.getItem(`wickline.drawings.${key}`)) || []; } catch { return []; }
  },
  save(key, json) {
    try { localStorage.setItem(`wickline.drawings.${key}`, json); } catch { /* ignore */ }
  },
};

// Undo / redo (#22): each saved change is one step, kept per chart and symbol while the app is open.
const HISTORY_MAX = 100;
const COALESCE_MS = 1000; // edits to the same field of the same drawing this close together are one step
/** The drawings as saved, without the `_` fields the renderer caches on them. */
const snapshot = (items) => JSON.stringify(items, (k, v) => (k.startsWith('_') ? undefined : v));

const clampSize = (v) => Math.max(SYMBOL_SIZE.min, Math.min(SYMBOL_SIZE.max, Math.round(Number(v)) || SYMBOL_SIZE.default));
const sizeStore = {
  load() {
    try { return clampSize(localStorage.getItem('wickline.symbolSize') ?? SYMBOL_SIZE.default); } catch { return SYMBOL_SIZE.default; }
  },
  save(v) { try { localStorage.setItem('wickline.symbolSize', String(v)); } catch { /* ignore */ } },
};

const clone = (o) => JSON.parse(JSON.stringify(o));
const POINT_KEYS = ['p1', 'p2', 'p3', 'p4'];

export class DrawingLayer {
  constructor({ formatPrice, onToolChange, onSelect, theme }) {
    this.formatPrice = formatPrice;
    this.onToolChange = onToolChange;
    this.onSelect = onSelect;
    this.theme = theme || { bg: '#0F1012', text: '#D9D5CD' };
    this.items = [];
    this.pending = null;
    this.selectedId = null;
    this.tool = 'cursor';
    this.key = null;
    this.bars = [];
    this.tfSec = 3600;
    this.chart = null;
    this.series = null;
    this.drag = null;
    this._histories = new Map(); // symbol → { undo, redo, last, mark, at }: see _changed
    const saved = settings.get('magnet', 'off');
    this.magnet = MAGNET_MODES.includes(saved) ? saved : 'off';
    this.symbolSize = sizeStore.load();
    this.focusText = false;      // a symbol was just placed: the draw bar should focus its label box
    this.hint = null;            // { time, price }: where the magnet is snapping right now
    this.shift = false;          // Shift is held: lines being placed or dragged snap to horizontal
    this._lastXY = null;         // last pointer position, to re-apply Shift without moving the mouse
    this._request = null;
    this._paneViews = [{ zOrder: () => 'top', renderer: () => ({ draw: (t) => this._draw(t) }) }];
    this._axisViews = [];
  }

  // --- ISeriesPrimitive -----------------------------------------------------
  attached({ chart, series, requestUpdate }) {
    this.chart = chart;
    this.series = series;
    this._request = requestUpdate;
    this._onKey = (e) => { if (e.key === 'Shift') this.setShift(e.type === 'keydown'); };
    this._onBlur = () => this.setShift(false);
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', this._onKey);
      window.addEventListener('keyup', this._onKey);
      window.addEventListener('blur', this._onBlur);
    }
  }
  detached() {
    this.series = null;
    this._request = null;
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKey);
      window.removeEventListener('keyup', this._onKey);
      window.removeEventListener('blur', this._onBlur);
    }
    this.shift = false;
  }
  updateAllViews() {}
  paneViews() { return this._paneViews; }
  priceAxisViews() { return this._axisViews; }

  // --- context ----------------------------------------------------------------
  setContext(symbolKey, tfSec) {
    this.key = symbolKey;
    this.tfSec = tfSec;
    this.items = store.load(symbolKey).filter((d) => TOOLS[d.type]).map((d) => (d.id ? d : { ...d, id: crypto.randomUUID() }));
    this.pending = null;
    // Back on a symbol: its history still applies unless its drawings changed meanwhile (another chart).
    const h = this._history(), now = snapshot(this.items);
    if (h.last !== now) Object.assign(h, { undo: [], redo: [], last: now, mark: null });
    this.select(null);
    this._changed(false);
  }

  setBars(bars) { this.bars = bars; this._request?.(); }
  setTheme(theme) { this.theme = theme; this._request?.(); }

  setTool(tool) {
    this.tool = tool;
    this.pending = null;
    if (tool !== 'cursor') this.select(null);
    this._request?.();
  }

  get selected() { return this.items.find((d) => d.id === this.selectedId) || null; }

  select(id) {
    if (id === this.selectedId) return;
    this.selectedId = id;
    this._request?.();
    this.onSelect?.(this.selected);
  }

  updateSelected(patch) {
    const d = this.selected;
    if (!d) return;
    if ('size' in patch && isSymbol(d.type)) {
      patch = { ...patch, size: clampSize(patch.size) };
      this.symbolSize = patch.size;
      sizeStore.save(patch.size);
    }
    Object.assign(d, patch);
    this._changed(true, `${d.id}:${Object.keys(patch).sort()}`);
    this.onSelect?.(d);
  }

  setMagnet(mode) {
    if (!MAGNET_MODES.includes(mode)) return;
    this.magnet = mode;
    this._setHint(null);
  }

  _setHint(h) {
    if (h?.time === this.hint?.time && h?.price === this.hint?.price) return;
    this.hint = h;
    this._request?.();
  }

  /** The bar's open, high, low or close nearest to the pointer, if the magnet is on and in range. */
  _magnetPrice(logical, y, price) {
    if (this.magnet === 'off') return null;
    const bar = this.bars[Math.round(logical)];
    if (!bar) return null;
    let best = null, bestD = Infinity;
    for (const v of [bar.open, bar.high, bar.low, bar.close]) {
      const vy = Number.isFinite(v) ? this._y(v) : null;
      if (vy != null && Math.abs(vy - y) < bestD) { best = v; bestD = Math.abs(vy - y); }
    }
    return best != null && (this.magnet === 'strong' || bestD <= MAGNET_PX) && best !== price ? best : null;
  }

  /** Shift pressed or released: re-apply it to the line being placed or dragged right away. */
  setShift(on) {
    if (this.shift === on) return;
    this.shift = on;
    if (!this._lastXY) return;
    if (this.pending) this.handleMove({ point: this._lastXY });
    else if (this.drag) this.dragMove(this._lastXY.x, this._lastXY.y);
  }

  /** `p` flattened to the anchor's price (a 0° line) when Shift is on and the tool is a line. */
  _flat(type, anchor, p, shift) {
    return shift && LINE_TOOLS.has(type) && anchor ? { time: p.time, price: anchor.price } : p;
  }

  cancel() {
    if (this.pending) { this.pending = null; this._finishTool(); return true; }
    if (this.selectedId) { this.select(null); return true; }
    return false;
  }

  /** A copy of the selected drawing (same points and look, unlocked) on top of it, selected so it can be dragged away. */
  duplicateSelected() {
    const d = this.selected;
    if (!d) return false;
    const copy = clone(d);
    for (const k of Object.keys(copy)) if (k.startsWith('_')) delete copy[k];
    copy.id = crypto.randomUUID();
    delete copy.locked;
    this.items.push(copy);
    this._changed(true);
    this.select(copy.id);
    return true;
  }

  /** Locks or unlocks the selected drawing. A locked drawing can still be selected, edited and deleted, but not dragged. */
  toggleLockSelected() {
    const d = this.selected;
    if (!d) return false;
    this.updateSelected({ locked: d.locked ? undefined : true });
    return true;
  }

  deleteSelected() {
    if (!this.selectedId) return false;
    this.items = this.items.filter((d) => d.id !== this.selectedId);
    this.select(null);
    this._changed(true);
    return true;
  }

  clearAll() {
    this.items = [];
    this.pending = null;
    this.select(null);
    this._changed(true);
  }

  /** Takes back the last change to this chart's drawings (Ctrl+Z). A drawing being placed is dropped first. */
  undo() {
    if (this.drag) return false;
    if (this.pending) return this.cancel();
    return this._travel('undo', 'redo');
  }

  /** Puts back what undo took back (Ctrl+Y, Ctrl+Shift+Z). */
  redo() {
    if (this.drag || this.pending) return false;
    return this._travel('redo', 'undo');
  }

  _history() {
    let h = this._histories.get(this.key);
    if (!h) this._histories.set(this.key, (h = { undo: [], redo: [], last: null, mark: null, at: 0 }));
    return h;
  }

  _travel(from, to) {
    if (!this.key) return false;
    const h = this._history();
    if (!h[from].length) return false;
    h[to].push(h.last);
    h.last = h[from].pop();
    h.mark = null;
    this.items = JSON.parse(h.last).filter((d) => TOOLS[d.type]);
    store.save(this.key, h.last);
    // Keep the selection if that drawing is still there, and refresh its toolbar (its look may be back to before).
    const keep = this.items.some((d) => d.id === this.selectedId) ? this.selectedId : null;
    this.selectedId = undefined;
    this.select(keep);
    this._changed(false);
    return true;
  }

  /**
   * Redraws after a change; `save` stores it and makes it an undo step. `mark` names an edit (a drawing's
   * field): a burst of the same edit (typing a label, dragging a slider) is one step.
   */
  _changed(save, mark = null) {
    if (save && this.key) {
      const h = this._history(), now = snapshot(this.items);
      if (h.last != null && now !== h.last) {
        if (!(mark && mark === h.mark && Date.now() - h.at < COALESCE_MS)) {
          h.undo.push(h.last);
          if (h.undo.length > HISTORY_MAX) h.undo.shift();
        } else if (h.undo.at(-1) === now) { // the burst ended where it started: nothing to undo
          h.undo.pop();
          mark = null;
        }
        h.redo = [];
        h.mark = mark;
        h.at = Date.now();
      }
      h.last = now;
      store.save(this.key, now);
    }
    this._axisViews = this.items.filter((d) => d.type === 'hline' || d.type === 'hray').map((d) => ({
      coordinate: () => this.series?.priceToCoordinate(d.p1.price) ?? -1000,
      text: () => this.formatPrice(d.p1.price),
      textColor: () => '#FFFFFF',
      backColor: () => d.color,
      visible: () => true,
      tickVisible: () => true,
    }));
    this._request?.();
  }

  _finishTool() {
    this.tool = 'cursor';
    this._setHint(null);
    this.onToolChange?.('cursor');
    this._request?.();
  }

  /**
   * A long/short placed with both clicks on one candle (or one price) would be a box with no width
   * (or no height): only its labels showing, and nothing to grab. Give it a ready-made size instead:
   * about a sixth of the visible bars wide, the target a little above (long) or below (short) the entry.
   */
  _sizePosition(item) {
    if (!this.chart || !this.series) return;
    const l1 = this.logicalFromTime(item.p1.time), l2 = this.logicalFromTime(item.p2.time);
    if (Math.abs(l2 - l1) < 1) {
      const range = this.chart.timeScale().getVisibleLogicalRange?.();
      const span = range ? range.to - range.from : 60;
      item.p2.time = this.timeFromLogical(Math.round(l1) + Math.max(5, Math.round(span / 6)));
    }
    const y1 = this._y(item.p1.price), y2 = this._y(item.p2.price);
    if (y1 != null && (y2 == null || Math.abs(y2 - y1) < 6)) {
      const h = this.chart.panes?.()[0]?.getHeight?.() || 400;
      const dy = Math.max(30, h * 0.08) * (item.type === 'long' ? -1 : 1);
      const price = this.series.coordinateToPrice(y1 + dy);
      if (price != null) item.p2.price = price;
    }
  }

  // --- time <-> logical index (works between bars and beyond the last bar) ---
  logicalFromTime(t) {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (t <= b[0].time) return (t - b[0].time) / this.tfSec;
    if (t >= b[n - 1].time) return n - 1 + (t - b[n - 1].time) / this.tfSec;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (b[mid].time <= t) lo = mid; else hi = mid;
    }
    return lo + (t - b[lo].time) / (b[hi].time - b[lo].time);
  }

  timeFromLogical(l) {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (l <= 0) return Math.round(b[0].time + l * this.tfSec);
    if (l >= n - 1) return Math.round(b[n - 1].time + (l - (n - 1)) * this.tfSec);
    const i = Math.floor(l), f = l - i;
    return Math.round(b[i].time + f * (b[i + 1].time - b[i].time));
  }

  /** An anchored VWAP's bar index and values (kept while the bars and the anchor stay the same). */
  _vwap(d) {
    const bars = this.bars, n = bars.length;
    const from = Math.max(0, Math.round(this.logicalFromTime(d.p1.time)));
    const key = `${from}|${n}|${n ? bars[n - 1].time : 0}|${n ? bars[n - 1].close : 0}|${n ? bars[0].time : 0}`;
    if (d._vwapKey !== key || d._vwapBars !== bars) {
      Object.defineProperty(d, '_vwapCache', { value: { from, values: anchoredVwap(bars, from) }, writable: true, configurable: true, enumerable: false });
      Object.defineProperty(d, '_vwapKey', { value: key, writable: true, configurable: true, enumerable: false });
      Object.defineProperty(d, '_vwapBars', { value: bars, writable: true, configurable: true, enumerable: false });
    }
    return d._vwapCache;
  }

  /**
   * A time's x. logicalToCoordinate() gives 0 for an index between two bars (issue #14: a Fib drawn on
   * 4h, seen on 1D, had a point at the chart's left edge), so place it between its two bars' x.
   */
  _x(time) {
    const ts = this.chart.timeScale(), l = this.logicalFromTime(time);
    const a = Math.floor(l), f = l - a;
    const xa = ts.logicalToCoordinate(a);
    if (xa == null || f < 1e-9) return xa;
    const xb = ts.logicalToCoordinate(a + 1);
    return xb == null ? xa : xa + (xb - xa) * f;
  }
  _y(price) { return this.series.priceToCoordinate(price); }

  /**
   * Chart position under (x, y) in the price pane, with time snapped to a bar. With `magnet`, the price
   * also snaps to that bar's open/high/low/close when the magnet is on (`snapped` says whether it did).
   */
  _point(x, y, snap = true, magnet = false) {
    if (!this.series || !this.chart) return null;
    const logical = this.chart.timeScale().coordinateToLogical(x);
    let price = this.series.coordinateToPrice(y);
    if (logical == null || price == null) return null;
    const m = magnet ? this._magnetPrice(logical, y, price) : null;
    if (m != null) price = m;
    return { logical, time: this.timeFromLogical(snap ? Math.round(logical) : logical), price, snapped: m != null };
  }

  /** Price on the line p1→p2 at a given time (for parallel channels). */
  _linePriceAt(p1, p2, time) {
    const l1 = this.logicalFromTime(p1.time), l2 = this.logicalFromTime(p2.time), l = this.logicalFromTime(time);
    if (l2 === l1) return p1.price;
    return p1.price + ((p2.price - p1.price) * (l - l1)) / (l2 - l1);
  }

  // --- creating drawings ----------------------------------------------------------
  /** Returns true when the click was used by the drawing layer. */
  handleClick(param) {
    if (this.tool === 'cursor') {
      if (!param.point) return false;
      const hit = this.hitTest(param.point.x, param.point.y);
      this.select(hit);
      return !!hit;
    }
    if (!param.point) return false;
    const pt = this._point(param.point.x, param.point.y, true, true);
    if (!pt) return false;
    const shift = param.shift ?? this.shift;
    const p = { time: pt.time, price: pt.price };
    const spec = TOOLS[this.tool];
    if (spec.freehand) return false;
    if (spec.points === 1) {
      const item = { id: crypto.randomUUID(), type: this.tool, p1: p, p2: { ...p }, color: spec.color };
      if (this.tool === 'text') item.text = t('draw.tool.text');
      if (spec.symbol) { item.text = ''; item.size = this.symbolSize; this.focusText = true; }
      this.items.push(item);
      this._changed(true);
      this._finishTool();
      this.select(item.id);
      return true;
    }
    if (spec.points === Infinity) {
      if (!this.pending) {
        this.pending = { id: crypto.randomUUID(), type: this.tool, p1: p, pts: [p, { ...p }], color: spec.color };
        this._request?.();
        return true;
      }
      const prev = this.pending.pts.at(-2);
      const px = prev ? this._x(prev.time) : null, py = prev ? this._y(prev.price) : null;
      if (px != null && py != null && Math.hypot(param.point.x - px, param.point.y - py) <= 6 && this.pending.pts.length >= 3) {
        this.pending.pts.pop();
        return this.finishPending();
      }
      if (this.pending.type === 'polyline' && this.pending.pts.length >= 4) {
        const x0 = this._x(this.pending.pts[0].time), y0 = this._y(this.pending.pts[0].price);
        if (x0 != null && y0 != null && Math.hypot(param.point.x - x0, param.point.y - y0) <= 8) {
          this.pending.pts.pop();
          this.pending.closed = true;
          return this.finishPending();
        }
      }
      this.pending.pts[this.pending.pts.length - 1] = p;
      this.pending.pts.push({ ...p });
      this._request?.();
      return true;
    }
    if (!this.pending) {
      this.pending = { id: crypto.randomUUID(), type: this.tool, p1: p, p2: { ...p }, color: spec.color, step: 1 };
      if (spec.points >= 3) this.pending.p3 = { ...p };
      if (spec.points >= 4) this.pending.p4 = { ...p };
      this._request?.();
      return true;
    }
    const pendingSpec = TOOLS[this.pending.type];
    if (pendingSpec?.points >= 3 && this.pending.step < pendingSpec.points - 1) {
      if (this.pending.step === 1) {
        this.pending.p2 = this._flat(this.pending.type, this.pending.p1, p, shift);
        this.pending.p3 = { ...this.pending.p2 };
        if (pendingSpec.points >= 4) this.pending.p4 = { ...this.pending.p2 };
      } else if (this.pending.step === 2) {
        this.pending.p3 = p;
        if (pendingSpec.points >= 4) this.pending.p4 = { ...p };
      }
      this.pending.step += 1;
      this._request?.();
      return true;
    }
    if (pendingSpec?.points === 4) this.pending.p4 = p;
    else if (pendingSpec?.points === 3) this.pending.p3 = p;
    else this.pending.p2 = this._flat(this.pending.type, this.pending.p1, p, shift);
    const item = this.pending;
    delete item.step;
    if (item.type === 'long' || item.type === 'short') {
      this._sizePosition(item);
      // Stop starts at the same distance on the other side (1:1 risk/reward); drag it to adjust.
      item.p3 = { time: item.p1.time, price: item.p1.price - (item.p2.price - item.p1.price) };
    }
    this.items.push(item);
    this.pending = null;
    this._changed(true);
    this._finishTool();
    this.select(item.id);
    return true;
  }

  finishPending() {
    const item = this.pending;
    if (!item || TOOLS[item.type]?.points !== Infinity) return false;
    if ((item.pts?.length || 0) < 2) return this.cancel();
    this.items.push(item);
    this.pending = null;
    this._changed(true);
    this._finishTool();
    this.select(item.id);
    return true;
  }

  handleMove(param) {
    if (!param.point) { this._setHint(null); return; }
    this._lastXY = { x: param.point.x, y: param.point.y };
    if (this.drag) return; // dragMove owns the pointer while a drawing is being dragged
    if (!this.pending && this.tool === 'cursor') { this._setHint(null); return; }
    const pt = this._point(param.point.x, param.point.y, true, true);
    if (!pt) return;
    const shift = param.sourceEvent ? !!param.sourceEvent.shiftKey : this.shift;
    const p = { time: pt.time, price: pt.price };
    let end = p;
    if (this.pending) {
      const pSpec = TOOLS[this.pending.type];
      if (pSpec?.points === Infinity && this.pending.pts?.length) {
        this.pending.pts[this.pending.pts.length - 1] = p;
      } else if (pSpec?.points >= 3 && this.pending.step === 2) {
        this.pending.p3 = p;
      } else if (pSpec?.points >= 4 && this.pending.step === 3) {
        this.pending.p4 = p;
      } else {
        end = this.pending.p2 = this._flat(this.pending.type, this.pending.p1, p, shift);
      }
    }
    this._setHint(pt.snapped && end.price === pt.price ? { time: end.time, price: end.price } : null);
    this._request?.();
  }

  // --- editing: drag a drawing or one of its handles --------------------------------
  _handles(d) {
    const pts = [];
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    switch (d.type) {
      case 'hline': pts.push(['p1', this.chart.timeScale().width() / 2, y1]); break;
      case 'hray': case 'crossline': case 'text': case 'arrowUp': case 'arrowDown': pts.push(['p1', x1, y1]); break;
      case 'avwap': { // the handle sits on the line at its anchor bar
        const { values } = this._vwap(d);
        pts.push(['p1', x1, values.length ? this._y(values[0]) : y1]);
        break;
      }
      case 'vline': pts.push(['p1', x1, 40]); break;
      case 'long': case 'short':
        pts.push(['p1', x1, y1], ['p2', this._x(d.p2.time), this._y(d.p2.price)]);
        if (d.p3) pts.push(['p3', x1, this._y(d.p3.price)]); // not while it's being placed
        break;
      case 'channel': {
        const off = d.p3.price - this._linePriceAt(d.p1, d.p2, d.p3.time);
        pts.push(['p1', x1, y1], ['p2', this._x(d.p2.time), this._y(d.p2.price)],
          ['p3', (x1 + this._x(d.p2.time)) / 2, this._y((d.p1.price + d.p2.price) / 2 + off)]);
        break;
      }
      case 'flatchannel': case 'disjoint': case 'pitchfork': case 'schiff': case 'modschiff': case 'insidepitchfork':
      case 'fibext': case 'fibchannel': case 'trendfibtime': case 'fibwedge': case 'pitchfan':
      case 'rotrect': case 'ellipse': case 'triangle': case 'arc': case 'curve': {
        pts.push(['p1', x1, y1], ['p2', this._x(d.p2.time), this._y(d.p2.price)]);
        if (d.p3) pts.push(['p3', this._x(d.p3.time), this._y(d.p3.price)]);
        break;
      }
      case 'doublecurve': {
        pts.push(['p1', x1, y1], ['p2', this._x(d.p2.time), this._y(d.p2.price)]);
        if (d.p3) pts.push(['p3', this._x(d.p3.time), this._y(d.p3.price)]);
        if (d.p4) pts.push(['p4', this._x(d.p4.time), this._y(d.p4.price)]);
        break;
      }
      case 'path': case 'polyline': {
        if (Array.isArray(d.pts)) d.pts.forEach((p, idx) => pts.push([`pt:${idx}`, this._x(p.time), this._y(p.price)]));
        break;
      }
      case 'brush': case 'highlighter': {
        if (Array.isArray(d.pts) && d.pts.length) {
          pts.push(['p1', this._x(d.pts[0].time), this._y(d.pts[0].price)]);
          if (d.pts.length > 1) {
            const last = d.pts.at(-1);
            pts.push(['p2', this._x(last.time), this._y(last.price)]);
          }
        }
        break;
      }
      default: pts.push(['p1', x1, y1], ['p2', this._x(d.p2.time), this._y(d.p2.price)]);
    }
    return pts.filter(([, x, y]) => x != null && y != null);
  }

  /** Starts dragging when (x, y) is on the selected drawing's handle or on any drawing (a locked one is only selected). */
  beginDrag(x, y) {
    if (!this.series) return false;
    const spec = TOOLS[this.tool];
    if (spec?.freehand) {
      const pt = this._point(x, y, false, false);
      if (!pt) return false;
      const p = { time: pt.time, price: pt.price };
      const item = { id: crypto.randomUUID(), type: this.tool, p1: p, pts: [p], color: spec.color };
      this.pending = item;
      this.drag = { freehand: true, item, lastX: x, lastY: y };
      this._request?.();
      return true;
    }
    if (this.tool !== 'cursor') return false;
    const sel = this.selected;
    if (sel && !sel.locked) {
      const h = this._handles(sel).find(([, hx, hy]) => Math.hypot(hx - x, hy - y) <= HANDLE_PX);
      if (h) { this.drag = { item: sel, handle: h[0], start: this._point(x, y, false), orig: clone(sel) }; return !!this.drag.start; }
    }
    const id = this.hitTest(x, y);
    if (!id) return false;
    this.select(id);
    const item = this.selected;
    if (item.locked) return false; // selected, but it stays where it is
    this.drag = { item, handle: 'body', start: this._point(x, y, false), orig: clone(item) };
    return !!this.drag.start;
  }

  dragMove(x, y, shift) {
    const d = this.drag;
    if (!d) return;
    this._lastXY = { x, y };
    if (shift != null) this.shift = shift;
    if (d.freehand) {
      if (Math.hypot(x - d.lastX, y - d.lastY) < 3) return;
      const pt = this._point(x, y, false, false);
      if (!pt) return;
      d.lastX = x; d.lastY = y;
      d.item.pts.push({ time: pt.time, price: pt.price });
      this._request?.();
      return;
    }
    const pt = this._point(x, y, false, d.handle !== 'body');
    if (!pt) return;
    const { item, orig } = d;
    if (d.handle === 'body') {
      const dl = Math.round(pt.logical - d.start.logical);
      const dp = pt.price - d.start.price;
      for (const k of POINT_KEYS) {
        if (!orig[k]) continue;
        item[k] = { time: this.timeFromLogical(this.logicalFromTime(orig[k].time) + dl), price: orig[k].price + dp };
      }
      if (Array.isArray(orig.pts)) {
        item.pts = orig.pts.map((q) => ({
          time: this.timeFromLogical(this.logicalFromTime(q.time) + dl),
          price: q.price + dp,
        }));
      }
    } else if (d.handle.startsWith('pt:')) {
      const idx = Number(d.handle.slice(3));
      const p = { time: this.timeFromLogical(Math.round(pt.logical)), price: pt.price };
      if (Array.isArray(item.pts) && idx >= 0 && idx < item.pts.length) {
        item.pts[idx] = p;
        if (idx === 0) item.p1 = p;
      }
    } else if (d.handle === 'p3' && (item.type === 'long' || item.type === 'short')) {
      item.p3 = { time: item.p1.time, price: pt.price };
    } else {
      const p = { time: this.timeFromLogical(Math.round(pt.logical)), price: pt.price };
      // Shift: keep the dragged end level with the other end (a 0° line).
      const other = d.handle === 'p1' ? item.p2 : d.handle === 'p2' ? item.p1 : null;
      item[d.handle] = this._flat(item.type, other, p, this.shift);
      this._setHint(pt.snapped && item[d.handle].price === pt.price ? { time: p.time, price: p.price } : null);
    }
    this._changed(false);
  }

  endDrag() {
    if (!this.drag) return;
    const freehand = this.drag.freehand ? this.drag.item : null;
    this.drag = null;
    this._setHint(null);
    if (freehand) {
      this.pending = null;
      this.items.push(freehand);
      this._changed(true);
      this._finishTool();
      this.select(freehand.id);
      return;
    }
    this._changed(true);
    this.onSelect?.(this.selected);
  }

  hitTest(x, y) {
    if (!this.series || !this.chart) return null;
    let best = null, bestD = HIT_PX;
    for (const d of this.items) {
      let dist = null;
      try { dist = this._distance(d, x, y); } catch { continue; }
      if (dist != null && dist <= bestD) { best = d.id; bestD = dist; }
    }
    return best;
  }

  _distance(d, x, y) {
    if (!d?.p1) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = d.p2 ? this._x(d.p2.time) : null, y2 = d.p2 ? this._y(d.p2.price) : null;
    if (y1 == null) return null;
    const inBox = (ax, ay, bx, by) => x >= Math.min(ax, bx) && x <= Math.max(ax, bx) && y >= Math.min(ay, by) && y <= Math.max(ay, by);
    switch (d.type) {
      case 'hline': return Math.abs(y - y1);
      case 'hray': return x1 != null && x >= x1 - HIT_PX ? Math.abs(y - y1) : null;
      case 'avwap': {
        const { from, values } = this._vwap(d);
        const i = Math.round(this.chart.timeScale().coordinateToLogical(x) ?? -1) - from;
        if (i < 0 || i >= values.length) return null;
        const vy = this._y(values[i]);
        return vy == null ? null : Math.abs(y - vy);
      }
      case 'vline': return x1 == null ? null : Math.abs(x - x1);
      case 'crossline': {
        const dH = Math.abs(y - y1);
        const dV = x1 == null ? Infinity : Math.abs(x - x1);
        return Math.min(dH, dV);
      }
      case 'text': return x1 != null && x >= x1 - 4 && x <= x1 + (d._w || 40) + 4 && y >= y1 - 16 && y <= y1 + 4 ? 0 : null;
      case 'arrowUp': case 'arrowDown': {
        if (x1 == null) return null;
        const b = this._symbolBox(d, x1, y1);
        return x >= b.left - 3 && x <= b.right + 3 && y >= b.top - 3 && y <= b.bottom + 3 ? 0 : null;
      }
      case 'trend': case 'arrow': case 'infoline': case 'trendangle':
        return x1 == null || x2 == null || y2 == null ? null : distToSegment(x, y, x1, y1, x2, y2);
      case 'ray': case 'extended': {
        if (x1 == null || x2 == null || y2 == null) return null;
        const [a, b, c, e] = extend(x1, y1, x2, y2, d.type === 'extended');
        return distToSegment(x, y, a, b, c, e);
      }
      case 'rect': case 'measure':
        return x1 == null || x2 == null || y2 == null ? null : inBox(x1, y1, x2, y2) ? 0 : null;
      case 'rotrect': {
        const c = this._rotRectCorners(d);
        if (!c) return null;
        let m = Infinity;
        for (let i = 0; i < 4; i++) {
          const a = c[i], b = c[(i + 1) % 4];
          m = Math.min(m, distToSegment(x, y, a[0], a[1], b[0], b[1]));
        }
        return m;
      }
      case 'circle': {
        if (x1 == null || x2 == null || y2 == null) return null;
        const R = Math.hypot(x2 - x1, y2 - y1);
        const dist = Math.hypot(x - x1, y - y1);
        return Math.min(Math.abs(dist - R), distToSegment(x, y, x1, y1, x2, y2));
      }
      case 'ellipse': {
        const e = this._ellipseGeometry(d);
        if (!e) return null;
        const dx = x - e.cx, dy = y - e.cy;
        const ca = Math.cos(-e.ang), sa = Math.sin(-e.ang);
        const lx = dx * ca - dy * sa, ly = dx * sa + dy * ca;
        const norm = Math.hypot(lx / Math.max(1, e.rx), ly / Math.max(1, e.ry));
        return norm <= 1.08 ? 0 : Math.abs(norm - 1) * Math.min(e.rx, e.ry);
      }
      case 'triangle': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        if (x3 == null || y3 == null) return null;
        return Math.min(
          distToSegment(x, y, x1, y1, x2, y2),
          distToSegment(x, y, x2, y2, x3, y3),
          distToSegment(x, y, x3, y3, x1, y1),
        );
      }
      case 'arc': {
        const g = this._arcGeometry(d);
        if (!g) return null;
        if (g.collinear) return distToSegment(x, y, x1, y1, x2, y2);
        let m = Infinity;
        for (let i = 1; i < g.pts.length; i++) {
          m = Math.min(m, distToSegment(x, y, g.pts[i - 1][0], g.pts[i - 1][1], g.pts[i][0], g.pts[i][1]));
        }
        return m;
      }
      case 'curve': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        if (x3 == null || y3 == null) return null;
        const [cx, cy] = this._curveControlPoint(x1, y1, x2, y2, x3, y3);
        let m = Infinity, px = x1, py = y1;
        for (let i = 1; i <= 24; i++) {
          const t = i / 24, u = 1 - t;
          const qx = u * u * x1 + 2 * u * t * cx + t * t * x2;
          const qy = u * u * y1 + 2 * u * t * cy + t * t * y2;
          m = Math.min(m, distToSegment(x, y, px, py, qx, qy));
          px = qx; py = qy;
        }
        return m;
      }
      case 'doublecurve': {
        if (x1 == null || x2 == null || y2 == null || !d.p3 || !d.p4) return null;
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        const x4 = this._x(d.p4.time), y4 = this._y(d.p4.price);
        if ([x3, y3, x4, y4].some((v) => v == null)) return null;
        let m = Infinity, px = x1, py = y1;
        for (let i = 1; i <= 32; i++) {
          const t = i / 32, u = 1 - t;
          const qx = u * u * u * x1 + 3 * u * u * t * x2 + 3 * u * t * t * x3 + t * t * t * x4;
          const qy = u * u * u * y1 + 3 * u * u * t * y2 + 3 * u * t * t * y3 + t * t * t * y4;
          m = Math.min(m, distToSegment(x, y, px, py, qx, qy));
          px = qx; py = qy;
        }
        return m;
      }
      case 'arrowmarker':
        return x1 == null || x2 == null || y2 == null ? null : distToSegment(x, y, x1, y1, x2, y2);
      case 'brush': case 'highlighter': case 'path': case 'polyline': {
        const pts = this._polylinePixels(d);
        if (!pts.length) return null;
        if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]);
        let m = Infinity;
        for (let i = 1; i < pts.length; i++) {
          m = Math.min(m, distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
        }
        if (d.closed && pts.length >= 3) {
          m = Math.min(m, distToSegment(x, y, pts.at(-1)[0], pts.at(-1)[1], pts[0][0], pts[0][1]));
        }
        return d.type === 'highlighter' ? Math.max(0, m - 5) : m;
      }
      case 'long': case 'short': {
        // A few pixels of margin, so even a very thin position can be picked up.
        if (!d.p3) return null;
        const y3 = this._y(d.p3.price);
        if (x1 == null || x2 == null || y2 == null || y3 == null) return null;
        const m = HIT_PX;
        return x >= Math.min(x1, x2) - m && x <= Math.max(x1, x2) + m && y >= Math.min(y1, y2, y3) - m && y <= Math.max(y1, y2, y3) + m ? 0 : null;
      }
      case 'channel': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const off = d.p3.price - this._linePriceAt(d.p1, d.p2, d.p3.time);
        const ya = this._y(d.p1.price + off), yb = this._y(d.p2.price + off);
        if (ya == null || yb == null) return null;
        const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
        if (x < minX - HIT_PX || x > maxX + HIT_PX) return null;
        const t = maxX === minX ? 0 : (x - x1) / (x2 - x1);
        const yl1 = y1 + (y2 - y1) * t, yl2 = ya + (yb - ya) * t;
        return y >= Math.min(yl1, yl2) - HIT_PX && y <= Math.max(yl1, yl2) + HIT_PX ? 0 : null;
      }
      case 'regtrend': {
        const g = this._regTrendGeometry(d);
        if (!g) return x1 == null || x2 == null || y2 == null ? null : distToSegment(x, y, x1, y1, x2, y2);
        const minX = Math.min(g.x1, g.x2), maxX = Math.max(g.x1, g.x2);
        if (x < minX - HIT_PX || x > maxX + HIT_PX) return null;
        const t = maxX === minX ? 0 : (x - g.x1) / (g.x2 - g.x1);
        const yTop = g.y1Up + (g.y2Up - g.y1Up) * t;
        const yBot = g.y1Dn + (g.y2Dn - g.y1Dn) * t;
        return y >= Math.min(yTop, yBot) - HIT_PX && y <= Math.max(yTop, yBot) + HIT_PX ? 0 : null;
      }
      case 'flatchannel': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const y3 = this._y(d.p3.price);
        if (y3 == null) return null;
        const minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
        if (x < minX - HIT_PX || x > maxX + HIT_PX) return null;
        const t = maxX === minX ? 0 : (x - x1) / (x2 - x1);
        const yl1 = y1 + (y2 - y1) * t;
        return y >= Math.min(yl1, y3) - HIT_PX && y <= Math.max(yl1, y3) + HIT_PX ? 0 : null;
      }
      case 'disjoint': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        if (x3 == null || y3 == null) return null;
        const dx = x2 - x1, dy = y2 - y1;
        const ya = y3 - dy * ((x1 - x3) / (dx || 1));
        const yb = y3 - dy * ((x2 - x3) / (dx || 1));
        return Math.min(distToSegment(x, y, x1, y1, x2, y2), distToSegment(x, y, x1, ya, x2, yb));
      }
      case 'pitchfork': case 'schiff': case 'modschiff': case 'insidepitchfork': {
        const pf = this._pitchforkGeometry(d);
        if (!pf) return null;
        let m = Infinity;
        for (const [ax, ay, bx, by] of pf.rays) {
          const [ex1, ey1, ex2, ey2] = extend(ax, ay, bx, by, false);
          m = Math.min(m, distToSegment(x, y, ex1, ey1, ex2, ey2));
        }
        return m;
      }
      case 'fib': {
        const g = this._fibGeometry(d, this.chart.timeScale().width());
        if (!g || x < g.left - HIT_PX || x > g.right + HIT_PX) return null;
        let m = Infinity;
        for (const lv of g.levels) m = Math.min(m, Math.abs(y - lv.y));
        return m;
      }
      case 'fibext': {
        const g = this._fibExtGeometry(d, this.chart.timeScale().width());
        if (!g) return null;
        let m = Math.min(distToSegment(x, y, g.x1, g.y1, g.x2, g.y2), distToSegment(x, y, g.x2, g.y2, g.x3, g.y3));
        if (x >= g.left - HIT_PX && x <= g.right + HIT_PX) {
          for (const lv of g.levels) m = Math.min(m, Math.abs(y - lv.y));
        }
        return m;
      }
      case 'fibchannel': {
        const g = this._fibChannelGeometry(d);
        if (!g) return null;
        let m = Infinity;
        for (const lv of g.levels) m = Math.min(m, distToSegment(x, y, x1, lv.ya, x2, lv.yb));
        return m;
      }
      case 'fibtimezone': case 'trendfibtime': {
        const xs = this._fibTimeLines(d, this.chart.timeScale().width());
        if (!xs) return null;
        let m = x1 != null && x2 != null && y2 != null ? distToSegment(x, y, x1, y1, x2, y2) : Infinity;
        for (const lv of xs) m = Math.min(m, Math.abs(x - lv.x));
        return m;
      }
      case 'fibfan': {
        const rays = this._fibFanRays(d);
        if (!rays) return null;
        let m = distToSegment(x, y, x1, y1, x2, y2);
        for (const r of rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          m = Math.min(m, distToSegment(x, y, ex1, ey1, ex2, ey2));
        }
        return m;
      }
      case 'fibcircles': {
        if (x1 == null || x2 == null || y2 == null) return null;
        const R = Math.hypot(x2 - x1, y2 - y1);
        const dist = Math.hypot(x - x1, y - y1);
        let m = distToSegment(x, y, x1, y1, x2, y2);
        for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]) {
          m = Math.min(m, Math.abs(dist - R * r));
        }
        return m;
      }
      case 'fibspiral': {
        const pts = this._fibSpiralPoints(d);
        if (!pts) return null;
        let m = distToSegment(x, y, x1, y1, x2, y2);
        for (let i = 1; i < pts.length; i++) {
          m = Math.min(m, distToSegment(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]));
        }
        return m;
      }
      case 'fibarcs': {
        if (x1 == null || x2 == null || y2 == null) return null;
        const R = Math.hypot(x2 - x1, y2 - y1);
        const dist = Math.hypot(x - x1, y - y1);
        let m = distToSegment(x, y, x1, y1, x2, y2);
        const upper = y2 < y1;
        if ((upper && y <= y1 + HIT_PX) || (!upper && y >= y1 - HIT_PX)) {
          for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]) {
            m = Math.min(m, Math.abs(dist - R * r));
          }
        }
        return m;
      }
      case 'fibwedge': {
        if (x1 == null || x2 == null || y2 == null || !d.p3) return null;
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        if (x3 == null || y3 == null) return null;
        let m = Math.min(distToSegment(x, y, x1, y1, x2, y2), distToSegment(x, y, x1, y1, x3, y3));
        const R = Math.max(Math.hypot(x2 - x1, y2 - y1), Math.hypot(x3 - x1, y3 - y1));
        const dist = Math.hypot(x - x1, y - y1);
        for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1]) m = Math.min(m, Math.abs(dist - R * r));
        return m;
      }
      case 'pitchfan': {
        const pf = this._pitchfanRays(d);
        if (!pf) return null;
        let m = distToSegment(x, y, pf.p2[0], pf.p2[1], pf.p3[0], pf.p3[1]);
        for (const r of pf.rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          m = Math.min(m, distToSegment(x, y, ex1, ey1, ex2, ey2));
        }
        return m;
      }
      case 'gannbox': case 'gannsquare': case 'gannsquarefixed': {
        const b = this._gannSquareBounds(d);
        if (!b) return null;
        const m = HIT_PX;
        return x >= b.left - m && x <= b.right + m && y >= b.top - m && y <= b.bottom + m ? 0 : null;
      }
      case 'gannfan': {
        const rays = this._gannFanRays(d);
        if (!rays) return null;
        let m = Infinity;
        for (const r of rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          m = Math.min(m, distToSegment(x, y, ex1, ey1, ex2, ey2));
        }
        return m;
      }
      default: return null;
    }
  }

  // --- rendering --------------------------------------------------------------
  _draw(target) {
    if (!this.series || !this.chart) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const list = this.pending ? [...this.items, this.pending] : this.items;
      for (const d of list) {
        ctx.save();
        try { this._drawItem(ctx, d, mediaSize, d === this.pending || d.id === this.selectedId); } catch { /* skip */ }
        ctx.restore();
      }
      const h = this.hint;
      const hx = h ? this._x(h.time) : null, hy = h ? this._y(h.price) : null;
      if (hx != null && hy != null) { // the magnet is snapping here
        ctx.beginPath();
        ctx.arc(hx, hy, 5, 0, Math.PI * 2);
        ctx.lineWidth = 2;
        ctx.strokeStyle = this.theme.text;
        ctx.stroke();
      }
    });
  }

  _regTrendGeometry(d) {
    const x1 = this._x(d.p1.time), x2 = this._x(d.p2.time);
    if (x1 == null || x2 == null || !this.bars?.length) return null;
    const i1 = this.logicalFromTime(d.p1.time), i2 = this.logicalFromTime(d.p2.time);
    if (!Number.isFinite(i1) || !Number.isFinite(i2)) return null;
    const lo = Math.max(0, Math.min(Math.round(i1), Math.round(i2)));
    const hi = Math.min(this.bars.length - 1, Math.max(Math.round(i1), Math.round(i2)));
    const count = hi - lo + 1;
    if (count < 2) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = lo; i <= hi; i++) {
      const k = i - lo;
      const y = this.bars[i].close;
      sx += k; sy += y; sxx += k * k; sxy += k * y;
    }
    const denom = count * sxx - sx * sx;
    const slope = denom ? (count * sxy - sx * sy) / denom : 0;
    const intercept = (sy - slope * sx) / count;
    let sq = 0;
    for (let i = lo; i <= hi; i++) {
      const pred = intercept + slope * (i - lo);
      sq += (this.bars[i].close - pred) ** 2;
    }
    const std = Math.sqrt(sq / count);
    const pStart = intercept;
    const pEnd = intercept + slope * (count - 1);
    const xa = this._x(this.bars[lo].time), xb = this._x(this.bars[hi].time);
    if (xa == null || xb == null) return null;
    const y1Mid = this._y(pStart), y2Mid = this._y(pEnd);
    const y1Up = this._y(pStart + 2 * std), y2Up = this._y(pEnd + 2 * std);
    const y1Dn = this._y(pStart - 2 * std), y2Dn = this._y(pEnd - 2 * std);
    if ([y1Mid, y2Mid, y1Up, y2Up, y1Dn, y2Dn].some((v) => v == null)) return null;
    return { x1: xa, x2: xb, y1Mid, y2Mid, y1Up, y2Up, y1Dn, y2Dn };
  }

  _pitchforkGeometry(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const mx = (x2 + x3) / 2, my = (y2 + y3) / 2;
    let ox = x1, oy = y1;
    if (d.type === 'schiff') {
      oy = (y1 + y2) / 2;
    } else if (d.type === 'modschiff') {
      ox = (x1 + x2) / 2;
      oy = (y1 + y2) / 2;
    } else if (d.type === 'insidepitchfork') {
      ox = (x1 + mx) / 2;
      oy = (y1 + my) / 2;
    }
    const dx = mx - ox, dy = my - oy;
    return {
      p2: [x2, y2],
      p3: [x3, y3],
      rays: [
        [ox, oy, ox + dx, oy + dy],
        [x2, y2, x2 + dx, y2 + dy],
        [x3, y3, x3 + dx, y3 + dy],
      ],
    };
  }

  /** A Fib's options, the span of its lines on screen, and each enabled level with its price and y. */
  _fibGeometry(d, width) {
    const x1 = this._x(d.p1.time), x2 = this._x(d.p2.time);
    if (x1 == null || x2 == null) return null;
    const cfg = fibOf(d);
    const levels = [];
    for (const lv of activeLevels(cfg)) {
      const price = levelPrice(d.p1.price, d.p2.price, lv.value, cfg.log);
      const y = this._y(price);
      if (y != null) levels.push({ ...lv, price, y });
    }
    return { cfg, levels, left: cfg.extendLeft ? 0 : Math.min(x1, x2), right: cfg.extendRight ? width : Math.max(x1, x2) };
  }

  _fibExtGeometry(d, width) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const diff = d.p2.price - d.p1.price;
    const ratios = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.272, 1.618, 2.618];
    const levels = [];
    for (const value of ratios) {
      const price = d.p3.price + diff * value;
      const y = this._y(price);
      if (y != null) levels.push({ value, price, y });
    }
    const left = Math.min(x2, x3);
    const right = Math.min(width, Math.max(x1, x2, x3) + 120);
    return { x1, y1, x2, y2, x3, y3, left, right: Math.max(left + 40, right), levels };
  }

  _fibChannelGeometry(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, y3].some((v) => v == null)) return null;
    const off = d.p3.price - this._linePriceAt(d.p1, d.p2, d.p3.time);
    const levels = [];
    for (const value of [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]) {
      const ya = this._y(d.p1.price + off * value);
      const yb = this._y(d.p2.price + off * value);
      if (ya != null && yb != null) levels.push({ value, ya, yb });
    }
    return { x1, y1, x2, y2, levels };
  }

  _fibTimeLines(d, width) {
    if (!d.p1 || !d.p2) return null;
    const l1 = this.logicalFromTime(d.p1.time), l2 = this.logicalFromTime(d.p2.time);
    const rawDl = l2 - l1;
    const dl = Math.abs(rawDl) < 1e-6 ? 1 : rawDl;
    const ts = this.chart.timeScale();
    const out = [];
    if (d.type === 'trendfibtime') {
      if (!d.p3) return null;
      const l3 = this.logicalFromTime(d.p3.time);
      for (const r of [0, 0.382, 0.5, 0.618, 1, 1.382, 1.618, 2, 2.618, 4.236]) {
        const x = ts.logicalToCoordinate(l3 + r * dl);
        if (x != null && x >= -10 && x <= width + 10) out.push({ label: String(r), x });
      }
    } else {
      for (const f of [0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144]) {
        const x = ts.logicalToCoordinate(l1 + f * dl);
        if (x != null && x >= -10 && x <= width + 10) out.push({ label: String(f), x });
      }
    }
    return out;
  }

  _fibFanRays(d) {
    if (!d.p1 || !d.p2) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    if ([x1, y1, x2, y2].some((v) => v == null)) return null;
    const rays = [];
    for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
      rays.push({ label: String(r), x1, y1, x2, y2: y1 + (y2 - y1) * r });
      if (r < 1) rays.push({ label: String(r), x1, y1, x2: x1 + (x2 - x1) * r, y2 });
    }
    return rays;
  }

  _fibSpiralPoints(d) {
    if (!d.p1 || !d.p2) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    if ([x1, y1, x2, y2].some((v) => v == null)) return null;
    const R = Math.max(4, Math.hypot(x2 - x1, y2 - y1));
    const a0 = Math.atan2(y2 - y1, x2 - x1);
    const phi = 1.618033988749895;
    const pts = [];
    const steps = 160;
    const start = -2 * Math.PI, end = 3.5 * Math.PI;
    for (let i = 0; i <= steps; i++) {
      const dt = start + ((end - start) * i) / steps;
      const r = R * Math.pow(phi, dt / (Math.PI / 2));
      if (r > 4000) break;
      const a = a0 + dt;
      pts.push([x1 + r * Math.cos(a), y1 + r * Math.sin(a)]);
    }
    return pts;
  }

  _pitchfanRays(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const rays = [0, 0.25, 0.382, 0.5, 0.618, 0.75, 1].map((r) => ({
      label: String(r),
      x1,
      y1,
      x2: x2 + (x3 - x2) * r,
      y2: y2 + (y3 - y2) * r,
    }));
    return { p2: [x2, y2], p3: [x3, y3], rays };
  }

  _gannSquareBounds(d) {
    if (!d.p1 || !d.p2) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    if ([x1, y1, x2, y2].some((v) => v == null)) return null;
    let bx2 = x2, by2 = y2;
    if (d.type === 'gannsquarefixed') {
      const side = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1));
      bx2 = x1 + (x2 >= x1 ? side : -side);
      by2 = y1 + (y2 >= y1 ? side : -side);
    }
    return {
      left: Math.min(x1, bx2),
      right: Math.max(x1, bx2),
      top: Math.min(y1, by2),
      bottom: Math.max(y1, by2),
      x1, y1, x2: bx2, y2: by2,
    };
  }

  _polylinePixels(d) {
    if (!Array.isArray(d.pts)) return [];
    const out = [];
    for (const p of d.pts) {
      const px = this._x(p.time), py = this._y(p.price);
      if (px != null && py != null) out.push([px, py]);
    }
    return out;
  }

  _rotRectCorners(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    if (len < 1e-6) return [[x1, y1], [x3, y1], [x3, y3], [x1, y3]];
    const nx = -dy / len, ny = dx / len;
    const h = (x3 - x1) * nx + (y3 - y1) * ny;
    return [[x1, y1], [x2, y2], [x2 + nx * h, y2 + ny * h], [x1 + nx * h, y1 + ny * h]];
  }

  _ellipseGeometry(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    const rx = Math.max(2, Math.hypot(x2 - x1, y2 - y1) / 2);
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy) || 1;
    const ry = Math.max(2, Math.abs(((x3 - x1) * -dy + (y3 - y1) * dx) / len));
    return { cx, cy, rx, ry, ang };
  }

  _curveControlPoint(x1, y1, x2, y2, x3, y3) {
    // Control point so the quadratic Bezier passes through (x3, y3) at t = 0.5
    return [2 * x3 - 0.5 * (x1 + x2), 2 * y3 - 0.5 * (y1 + y2)];
  }

  _arcGeometry(d) {
    if (!d.p1 || !d.p2 || !d.p3) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
    if ([x1, y1, x2, y2, x3, y3].some((v) => v == null)) return null;
    const det = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
    if (Math.abs(det) < 1e-4) return { collinear: true, pts: [[x1, y1], [x2, y2]] };
    const a2 = x1 * x1 + y1 * y1, b2 = x2 * x2 + y2 * y2, c2 = x3 * x3 + y3 * y3;
    const cx = (a2 * (y2 - y3) + b2 * (y3 - y1) + c2 * (y1 - y2)) / det;
    const cy = (a2 * (x3 - x2) + b2 * (x1 - x3) + c2 * (x2 - x1)) / det;
    const r = Math.hypot(x1 - cx, y1 - cy);
    if (r > 5000) return { collinear: true, pts: [[x1, y1], [x3, y3], [x2, y2]] };
    const a1 = Math.atan2(y1 - cy, x1 - cx);
    const a3 = Math.atan2(y3 - cy, x3 - cx);
    const a2Ang = Math.atan2(y2 - cy, x2 - cx);
    const norm = (a) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const d3 = norm(a3 - a1), d2 = norm(a2Ang - a1);
    const span = d3 < d2 ? d2 : d2 - Math.PI * 2;
    const pts = [];
    for (let i = 0; i <= 36; i++) {
      const ang = a1 + (span * i) / 36;
      pts.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
    }
    return { collinear: false, pts };
  }

  _gannFanRays(d) {
    if (!d.p1 || !d.p2) return null;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    if ([x1, y1, x2, y2].some((v) => v == null)) return null;
    const dx = x2 - x1, dy = y2 - y1;
    if (Math.hypot(dx, dy) < 1) return null;
    const angles = [
      ['1/8', 1 / 8, 1], ['1/4', 1 / 4, 1], ['1/3', 1 / 3, 1], ['1/2', 1 / 2, 1],
      ['1/1', 1, 1],
      ['2/1', 1, 1 / 2], ['3/1', 1, 1 / 3], ['4/1', 1, 1 / 4], ['8/1', 1, 1 / 8],
    ];
    return angles.map(([label, sx, sy]) => ({ label, x1, y1, x2: x1 + dx * sx, y2: y1 + dy * sy, main: label === '1/1' }));
  }

  _label(ctx, text, x, y, bg, align = 'center') {
    ctx.font = '600 11px -apple-system, "Segoe UI", Roboto, sans-serif';
    const lines = String(text).split('\n');
    const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 12;
    const h = lines.length * 15 + 6;
    const left = align === 'center' ? x - w / 2 : align === 'right' ? x - w : x;
    ctx.fillStyle = bg;
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(left, y - h / 2, w, h, 4); else ctx.rect(left, y - h / 2, w, h);
    ctx.fill();
    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    lines.forEach((l, k) => ctx.fillText(l, left + 6, y - h / 2 + 3 + 7.5 + k * 15));
  }

  /** Arrow geometry for a symbol whose tip is at (x, y): the label sits beyond the tail. */
  _symbolGeom(d, x, y) {
    const s = clampSize(d.size ?? SYMBOL_SIZE.default);
    const up = d.type === 'arrowUp';
    const dir = up ? 1 : -1;              // the arrow body extends away from the tip: down for ▲, up for ▼
    const gap = Math.max(2, s * 0.2);      // keeps the tip off the candle it points at
    const h = s * 1.8, w = s * 1.4, headH = s * 0.9, shaftW = w * 0.46;
    const tipY = y + (up ? gap : -gap);
    const tailY = tipY + dir * h;
    return { s, up, dir, w, h, headH, shaftW, tipY, tailY, labelY: tailY + dir * 3 };
  }

  _symbolBox(d, x, y) {
    const g = this._symbolGeom(d, x, y);
    const tw = d.text ? (d._w ?? d.text.length * g.s * 0.6) : 0;
    const half = Math.max(g.w / 2, tw / 2);
    const labelH = d.text ? g.s * 1.25 : 0;
    const far = g.labelY + g.dir * labelH;
    return { left: x - half, right: x + half, top: Math.min(g.tipY, far), bottom: Math.max(g.tipY, far) };
  }

  _drawSymbol(ctx, d, x, y) {
    const g = this._symbolGeom(d, x, y);
    const { w, shaftW, headH, tipY, tailY, dir } = g;
    const neck = tipY + dir * headH; // where the head meets the shaft
    ctx.fillStyle = d.color;
    ctx.beginPath();
    ctx.moveTo(x, tipY);
    ctx.lineTo(x + w / 2, neck);
    ctx.lineTo(x + shaftW / 2, neck);
    ctx.lineTo(x + shaftW / 2, tailY);
    ctx.lineTo(x - shaftW / 2, tailY);
    ctx.lineTo(x - shaftW / 2, neck);
    ctx.lineTo(x - w / 2, neck);
    ctx.closePath();
    ctx.fill();
    if (!d.text) { d._w = 0; return; }
    ctx.font = `600 ${g.s}px -apple-system, "Segoe UI", Roboto, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = g.up ? 'top' : 'bottom';
    ctx.shadowColor = this.theme.bg;
    ctx.shadowBlur = 4;
    ctx.fillStyle = this.theme.text;
    ctx.fillText(d.text, x, g.labelY);
    d._w = ctx.measureText(d.text).width;
  }

  _drawItem(ctx, d, size, active) {
    if (!d?.p1) return;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = d.p2 ? this._x(d.p2.time) : null, y2 = d.p2 ? this._y(d.p2.price) : null;
    if (y1 == null) return;
    ctx.lineWidth = 2;
    ctx.strokeStyle = d.color;
    ctx.fillStyle = d.color;
    if (STROKE_TOOLS.has(d.type)) { // the line's style and thickness, as set in the drawing's toolbar
      const { width, dash } = strokeOf(d);
      ctx.lineWidth = width;
      ctx.setLineDash(dash);
    }
    ctx.font = '11px -apple-system, "Segoe UI", Roboto, sans-serif';
    const line = (ax, ay, bx, by) => { ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke(); };

    switch (d.type) {
      case 'hline': line(0, y1, size.width, y1); break;
      case 'hray': if (x1 != null) line(x1, y1, size.width, y1); break;
      case 'avwap': {
        // The line from the anchor bar to the newest one, drawn only where it's on screen.
        const { from, values } = this._vwap(d);
        if (!values.length) break;
        const ts = this.chart.timeScale();
        const range = ts.getVisibleLogicalRange?.();
        const lo = Math.max(0, Math.floor((range?.from ?? from) - from) - 1);
        const hi = Math.min(values.length - 1, Math.ceil((range?.to ?? from + values.length) - from) + 1);
        ctx.beginPath();
        let started = false, lx = null, ly = null;
        for (let i = lo; i <= hi; i++) {
          const px = ts.logicalToCoordinate(from + i), py = this._y(values[i]);
          if (px == null || py == null) continue;
          if (started) ctx.lineTo(px, py); else { ctx.moveTo(px, py); started = true; }
          lx = px; ly = py;
        }
        ctx.stroke();
        if (lx != null && d.labels !== false && hi === values.length - 1) {
          this._label(ctx, `${t('draw.avwapShort')} ${this.formatPrice(values[values.length - 1])}`, lx + 6, ly, d.color, 'left');
        }
        break;
      }
      case 'vline': if (x1 != null) line(x1, 0, x1, size.height); break;
      case 'crossline':
        line(0, y1, size.width, y1);
        if (x1 != null) line(x1, 0, x1, size.height);
        break;
      case 'text': {
        if (x1 == null) break;
        ctx.font = '600 14px -apple-system, "Segoe UI", Roboto, sans-serif';
        ctx.textBaseline = 'alphabetic';
        ctx.shadowColor = this.theme.bg;
        ctx.shadowBlur = 4;
        const text = d.text || t('draw.tool.text');
        ctx.fillText(text, x1, y1);
        d._w = ctx.measureText(text).width;
        break;
      }
      case 'arrowUp': case 'arrowDown': if (x1 != null) this._drawSymbol(ctx, d, x1, y1); break;
      case 'brush': case 'highlighter': {
        const pts = this._polylinePixels(d);
        if (!pts.length) break;
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        if (d.type === 'highlighter') {
          ctx.globalAlpha = 0.32;
          ctx.lineWidth = 14;
        } else {
          ctx.lineWidth = 2.5;
        }
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        if (pts.length === 1) {
          ctx.lineTo(pts[0][0] + 0.1, pts[0][1]);
        } else {
          for (let i = 1; i < pts.length - 1; i++) {
            const mx = (pts[i][0] + pts[i + 1][0]) / 2;
            const my = (pts[i][1] + pts[i + 1][1]) / 2;
            ctx.quadraticCurveTo(pts[i][0], pts[i][1], mx, my);
          }
          ctx.lineTo(pts.at(-1)[0], pts.at(-1)[1]);
        }
        ctx.stroke();
        ctx.restore();
        break;
      }
      case 'path': case 'polyline': {
        const pts = this._polylinePixels(d);
        if (pts.length < 2) break;
        ctx.save();
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
        if (d.closed) {
          ctx.closePath();
          ctx.fillStyle = rgba(d.color, 0.14);
          ctx.fill();
        }
        ctx.stroke();
        if (d.type === 'path') {
          const [ax, ay] = pts.at(-2), [bx, by] = pts.at(-1);
          const ang = Math.atan2(by - ay, bx - ax), s = 12;
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(bx - s * Math.cos(ang - 0.45), by - s * Math.sin(ang - 0.45));
          ctx.lineTo(bx - s * Math.cos(ang + 0.45), by - s * Math.sin(ang + 0.45));
          ctx.closePath();
          ctx.fillStyle = d.color;
          ctx.fill();
        }
        ctx.restore();
        break;
      }
      default: break;
    }
    if (['hline', 'hray', 'vline', 'crossline', 'text', 'arrowUp', 'arrowDown', 'brush', 'highlighter', 'path', 'polyline'].includes(d.type)) {
      this._drawLineLabel(ctx, d, size);
      if (active) for (const [, hx, hy] of this._handles(d)) this._handle(ctx, hx, hy, d.color);
      return;
    }
    if (x1 == null || x2 == null || y2 == null) return;

    switch (d.type) {
      case 'trend': line(x1, y1, x2, y2); break;
      case 'infoline': {
        line(x1, y1, x2, y2);
        const diff = d.p2.price - d.p1.price;
        const pct = d.p1.price ? (diff / d.p1.price) * 100 : 0;
        const ang = (-Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
        const b1 = this.logicalFromTime(d.p1.time), b2 = this.logicalFromTime(d.p2.time);
        const barsStr = Number.isFinite(b1) && Number.isFinite(b2) ? ` · ${Math.abs(Math.round(b2 - b1))} bars` : '';
        const text = `${diff >= 0 ? '+' : ''}${this.formatPrice(diff)} (${pct >= 0 ? '+' : ''}${fixed(pct, 2)}%) · ${fixed(ang, 1)}°${barsStr}`;
        this._label(ctx, text, (x1 + x2) / 2, Math.min(y1, y2) - 10, d.color, 'center');
        break;
      }
      case 'trendangle': {
        line(x1, y1, x2, y2);
        const angRad = Math.atan2(y2 - y1, x2 - x1);
        const deg = (-angRad * 180) / Math.PI;
        const r = Math.min(36, Math.max(18, Math.hypot(x2 - x1, y2 - y1) * 0.4));
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        line(x1, y1, x1 + r + 12, y1);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(x1, y1, r, Math.min(0, angRad), Math.max(0, angRad));
        ctx.stroke();
        ctx.restore();
        this._label(ctx, `${fixed(deg, 1)}°`, x1 + r + 8, y1 + (deg >= 0 ? -8 : 12), d.color, 'left');
        break;
      }
      case 'ray': case 'extended': { const [a, b, c, e] = extend(x1, y1, x2, y2, d.type === 'extended'); line(a, b, c, e); break; }
      case 'arrow': {
        line(x1, y1, x2, y2);
        const ang = Math.atan2(y2 - y1, x2 - x1), s = 12;
        ctx.beginPath();
        ctx.moveTo(x2, y2);
        ctx.lineTo(x2 - s * Math.cos(ang - 0.45), y2 - s * Math.sin(ang - 0.45));
        ctx.lineTo(x2 - s * Math.cos(ang + 0.45), y2 - s * Math.sin(ang + 0.45));
        ctx.closePath();
        ctx.fill();
        break;
      }
      case 'arrowmarker': {
        ctx.save();
        ctx.lineWidth = 4;
        ctx.lineCap = 'round';
        line(x1, y1, x2, y2);
        const ang = Math.atan2(y2 - y1, x2 - x1), s = 18;
        ctx.beginPath();
        ctx.moveTo(x2 + Math.cos(ang) * 4, y2 + Math.sin(ang) * 4);
        ctx.lineTo(x2 - s * Math.cos(ang - 0.5), y2 - s * Math.sin(ang - 0.5));
        ctx.lineTo(x2 - s * Math.cos(ang + 0.5), y2 - s * Math.sin(ang + 0.5));
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        break;
      }
      case 'rect':
        ctx.fillStyle = rgba(d.color, 0.15);
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.lineWidth = 1;
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        break;
      case 'rotrect': {
        const c = this._rotRectCorners(d);
        if (!c) { line(x1, y1, x2, y2); break; }
        ctx.fillStyle = rgba(d.color, 0.15);
        ctx.beginPath();
        c.forEach(([cx, cy], i) => (i ? ctx.lineTo(cx, cy) : ctx.moveTo(cx, cy)));
        ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 1.2;
        ctx.stroke();
        break;
      }
      case 'circle': {
        const R = Math.hypot(x2 - x1, y2 - y1);
        ctx.fillStyle = rgba(d.color, 0.12);
        ctx.beginPath();
        ctx.arc(x1, y1, Math.max(1, R), 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.stroke();
        break;
      }
      case 'ellipse': {
        const e = this._ellipseGeometry(d);
        if (!e) { line(x1, y1, x2, y2); break; }
        ctx.fillStyle = rgba(d.color, 0.12);
        ctx.beginPath();
        ctx.ellipse(e.cx, e.cy, e.rx, e.ry, e.ang, 0, Math.PI * 2);
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.stroke();
        break;
      }
      case 'triangle': {
        const x3 = this._x(d.p3?.time), y3 = this._y(d.p3?.price);
        if (x3 == null || y3 == null) { line(x1, y1, x2, y2); break; }
        ctx.fillStyle = rgba(d.color, 0.15);
        ctx.beginPath();
        ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x3, y3);
        ctx.closePath();
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.stroke();
        break;
      }
      case 'arc': {
        const g = this._arcGeometry(d);
        if (!g || g.pts.length < 2) { line(x1, y1, x2, y2); break; }
        ctx.beginPath();
        g.pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
        ctx.lineWidth = 1.6;
        ctx.stroke();
        break;
      }
      case 'curve': {
        const x3 = this._x(d.p3?.time), y3 = this._y(d.p3?.price);
        if (x3 == null || y3 == null) { line(x1, y1, x2, y2); break; }
        const [cx, cy] = this._curveControlPoint(x1, y1, x2, y2, x3, y3);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.quadraticCurveTo(cx, cy, x2, y2);
        ctx.lineWidth = 1.8;
        ctx.stroke();
        break;
      }
      case 'doublecurve': {
        const x3 = this._x(d.p3?.time), y3 = this._y(d.p3?.price);
        const x4 = this._x(d.p4?.time), y4 = this._y(d.p4?.price);
        if ([x3, y3, x4, y4].some((v) => v == null)) { line(x1, y1, x2, y2); break; }
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.bezierCurveTo(x2, y2, x3, y3, x4, y4);
        ctx.lineWidth = 1.8;
        ctx.stroke();
        break;
      }
      case 'channel': {
        const off = d.p3.price - this._linePriceAt(d.p1, d.p2, d.p3.time);
        const ya = this._y(d.p1.price + off), yb = this._y(d.p2.price + off);
        if (ya == null || yb == null) break;
        ctx.fillStyle = rgba(d.color, 0.12);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x2, yb); ctx.lineTo(x1, ya); ctx.closePath(); ctx.fill();
        line(x1, y1, x2, y2);
        line(x1, ya, x2, yb);
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, (y1 + ya) / 2, x2, (y2 + yb) / 2);
        ctx.setLineDash([]);
        break;
      }
      case 'regtrend': {
        const g = this._regTrendGeometry(d);
        if (!g) { line(x1, y1, x2, y2); break; }
        ctx.fillStyle = rgba(d.color, 0.12);
        ctx.beginPath(); ctx.moveTo(g.x1, g.y1Up); ctx.lineTo(g.x2, g.y2Up); ctx.lineTo(g.x2, g.y2Dn); ctx.lineTo(g.x1, g.y1Dn); ctx.closePath(); ctx.fill();
        line(g.x1, g.y1Mid, g.x2, g.y2Mid);
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(g.x1, g.y1Up, g.x2, g.y2Up);
        line(g.x1, g.y1Dn, g.x2, g.y2Dn);
        ctx.setLineDash([]);
        break;
      }
      case 'flatchannel': {
        const y3 = this._y(d.p3.price);
        if (y3 == null) break;
        ctx.fillStyle = rgba(d.color, 0.12);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x2, y3); ctx.lineTo(x1, y3); ctx.closePath(); ctx.fill();
        line(x1, y1, x2, y2);
        line(x1, y3, x2, y3);
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, (y1 + y3) / 2, x2, (y2 + y3) / 2);
        ctx.setLineDash([]);
        break;
      }
      case 'disjoint': {
        const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
        if (x3 == null || y3 == null) { line(x1, y1, x2, y2); break; }
        const dx = x2 - x1, dy = y2 - y1;
        const ya = y3 - dy * ((x1 - x3) / (dx || 1));
        const yb = y3 - dy * ((x2 - x3) / (dx || 1));
        ctx.fillStyle = rgba(d.color, 0.10);
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.lineTo(x2, yb); ctx.lineTo(x1, ya); ctx.closePath(); ctx.fill();
        line(x1, y1, x2, y2);
        line(x1, ya, x2, yb);
        break;
      }
      case 'pitchfork': case 'schiff': case 'modschiff': case 'insidepitchfork': {
        const pf = this._pitchforkGeometry(d);
        if (!pf) break;
        const [m0x, m0y, m1x, m1y] = extend(...pf.rays[0], false);
        const [u0x, u0y, u1x, u1y] = extend(...pf.rays[1], false);
        const [l0x, l0y, l1x, l1y] = extend(...pf.rays[2], false);
        ctx.fillStyle = rgba(d.color, 0.10);
        ctx.beginPath(); ctx.moveTo(u0x, u0y); ctx.lineTo(u1x, u1y); ctx.lineTo(l1x, l1y); ctx.lineTo(l0x, l0y); ctx.closePath(); ctx.fill();
        line(m0x, m0y, m1x, m1y);
        line(u0x, u0y, u1x, u1y);
        line(l0x, l0y, l1x, l1y);
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(pf.p2[0], pf.p2[1], pf.p3[0], pf.p3[1]);
        ctx.setLineDash([]);
        break;
      }
      case 'fib': {
        const g = this._fibGeometry(d, size.width);
        if (!g) break;
        const { cfg, left, right } = g;
        let prevY = null;
        for (const lv of g.levels) {
          if (cfg.fill && prevY != null) {
            ctx.fillStyle = rgba(lv.color, 0.1);
            ctx.fillRect(left, Math.min(prevY, lv.y), right - left, Math.abs(lv.y - prevY));
          }
          ctx.strokeStyle = lv.color;
          ctx.lineWidth = 1;
          line(left, lv.y, right, lv.y);
          const text = labelText(cfg, lv.value, this.formatPrice(lv.price));
          if (text) {
            ctx.fillStyle = lv.color;
            ctx.textBaseline = 'middle';
            // Beside the line's start; inside the chart, above the line, when it runs off the left edge.
            if (cfg.extendLeft) { ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.fillText(text, left + 6, lv.y - 2); }
            else { ctx.textAlign = 'right'; ctx.fillText(text, left - 6, lv.y); }
          }
          prevY = lv.y;
        }
        if (cfg.trend) {
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = '#8E8A82';
          line(x1, y1, x2, y2);
          ctx.setLineDash([]);
        }
        break;
      }
      case 'fibext': {
        const g = this._fibExtGeometry(d, size.width);
        if (!g) break;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.strokeStyle = rgba(d.color, 0.7); ctx.lineWidth = 1;
        line(g.x1, g.y1, g.x2, g.y2);
        line(g.x2, g.y2, g.x3, g.y3);
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        for (const lv of g.levels) {
          ctx.strokeStyle = d.color;
          line(g.left, lv.y, g.right, lv.y);
          ctx.fillStyle = d.color;
          ctx.fillText(`${lv.value} (${this.formatPrice(lv.price)})`, g.left + 4, lv.y - 2);
        }
        ctx.restore();
        break;
      }
      case 'fibchannel': {
        const g = this._fibChannelGeometry(d);
        if (!g) break;
        ctx.save();
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        for (let i = 0; i < g.levels.length; i++) {
          const lv = g.levels[i];
          if (i > 0) {
            const prev = g.levels[i - 1];
            ctx.fillStyle = rgba(d.color, 0.06);
            ctx.beginPath(); ctx.moveTo(x1, prev.ya); ctx.lineTo(x2, prev.yb); ctx.lineTo(x2, lv.yb); ctx.lineTo(x1, lv.ya); ctx.closePath(); ctx.fill();
          }
          ctx.lineWidth = lv.value === 0 || lv.value === 1 ? 1.6 : 1;
          ctx.setLineDash(lv.value === 0 || lv.value === 1 ? [] : [4, 4]);
          line(x1, lv.ya, x2, lv.yb);
          ctx.fillStyle = d.color;
          ctx.fillText(String(lv.value), x1 + 4, lv.ya - 2);
        }
        ctx.restore();
        break;
      }
      case 'fibtimezone': case 'trendfibtime': {
        const xs = this._fibTimeLines(d, size.width);
        if (!xs) break;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, y1, x2, y2);
        if (d.type === 'trendfibtime' && d.p3) {
          const x3 = this._x(d.p3.time), y3 = this._y(d.p3.price);
          if (x3 != null && y3 != null) line(x2, y2, x3, y3);
        }
        ctx.setLineDash([]);
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        for (const lv of xs) {
          ctx.lineWidth = 1.2;
          line(lv.x, 0, lv.x, size.height);
          ctx.fillStyle = d.color;
          ctx.fillText(lv.label, lv.x + 4, size.height - 6);
        }
        ctx.restore();
        break;
      }
      case 'fibfan': {
        const rays = this._fibFanRays(d);
        if (!rays) break;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.setLineDash([]);
        for (const r of rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          ctx.lineWidth = r.label === '1' ? 1.5 : 1;
          line(ex1, ey1, ex2, ey2);
          ctx.fillStyle = d.color;
          ctx.fillText(r.label, r.x2 + 4, r.y2 - 2);
        }
        ctx.restore();
        break;
      }
      case 'fibcircles': {
        const R = Math.hypot(x2 - x1, y2 - y1);
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, y1, x2, y2);
        ctx.setLineDash([]);
        ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
        for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]) {
          const rad = R * r;
          if (rad < 1 || rad > 3000) continue;
          ctx.lineWidth = r === 1 ? 1.6 : 1;
          ctx.beginPath(); ctx.arc(x1, y1, rad, 0, Math.PI * 2); ctx.stroke();
          ctx.fillStyle = d.color;
          ctx.fillText(String(r), x1 + rad * 0.707 + 3, y1 - rad * 0.707 - 2);
        }
        ctx.restore();
        break;
      }
      case 'fibspiral': {
        const pts = this._fibSpiralPoints(d);
        if (!pts || pts.length < 2) break;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, y1, x2, y2);
        ctx.setLineDash([]);
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        pts.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
        ctx.stroke();
        ctx.restore();
        break;
      }
      case 'fibarcs': {
        const R = Math.hypot(x2 - x1, y2 - y1);
        const upper = y2 < y1;
        const startA = upper ? Math.PI : 0;
        const endA = upper ? Math.PI * 2 : Math.PI;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(x1, y1, x2, y2);
        ctx.setLineDash([]);
        ctx.textAlign = 'center'; ctx.textBaseline = upper ? 'bottom' : 'top';
        for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618]) {
          const rad = R * r;
          if (rad < 1 || rad > 3000) continue;
          ctx.lineWidth = r === 1 ? 1.6 : 1;
          ctx.beginPath(); ctx.arc(x1, y1, rad, startA, endA); ctx.stroke();
          ctx.fillStyle = d.color;
          ctx.fillText(String(r), x1, y1 + (upper ? -rad - 2 : rad + 2));
        }
        ctx.restore();
        break;
      }
      case 'fibwedge': {
        const x3 = this._x(d.p3?.time), y3 = this._y(d.p3?.price);
        if (x3 == null || y3 == null) { line(x1, y1, x2, y2); break; }
        const a2 = Math.atan2(y2 - y1, x2 - x1);
        const a3 = Math.atan2(y3 - y1, x3 - x1);
        let diff = a3 - a2;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        const R = Math.max(Math.hypot(x2 - x1, y2 - y1), Math.hypot(x3 - x1, y3 - y1));
        ctx.save();
        ctx.lineWidth = 1.5;
        line(x1, y1, x2, y2);
        line(x1, y1, x3, y3);
        ctx.lineWidth = 1;
        const midA = a2 + diff / 2;
        for (const r of [0.236, 0.382, 0.5, 0.618, 0.786, 1]) {
          const rad = R * r;
          if (rad < 2) continue;
          ctx.beginPath();
          ctx.arc(x1, y1, rad, diff >= 0 ? a2 : a2 + diff, diff >= 0 ? a2 + diff : a2);
          ctx.stroke();
          ctx.fillStyle = d.color;
          ctx.fillText(String(r), x1 + rad * Math.cos(midA) + 3, y1 + rad * Math.sin(midA));
        }
        ctx.restore();
        break;
      }
      case 'pitchfan': {
        const pf = this._pitchfanRays(d);
        if (!pf) break;
        ctx.save();
        ctx.setLineDash([4, 4]); ctx.lineWidth = 1;
        line(pf.p2[0], pf.p2[1], pf.p3[0], pf.p3[1]);
        ctx.setLineDash([]);
        for (const r of pf.rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          ctx.lineWidth = r.label === '0.5' ? 1.6 : 1;
          line(ex1, ey1, ex2, ey2);
          ctx.fillStyle = d.color;
          ctx.fillText(r.label, r.x2 + 4, r.y2 - 2);
        }
        ctx.restore();
        break;
      }
      case 'gannbox': case 'gannsquare': case 'gannsquarefixed': {
        const b = this._gannSquareBounds(d);
        if (!b) break;
        const w = b.right - b.left, h = b.bottom - b.top;
        const divs = d.type === 'gannbox' ? [0, 0.25, 0.382, 0.5, 0.618, 0.75, 1] : [0, 0.25, 0.5, 0.75, 1];
        ctx.save();
        ctx.fillStyle = rgba(d.color, 0.08);
        ctx.fillRect(b.left, b.top, w, h);
        ctx.lineWidth = 1.4;
        ctx.strokeRect(b.left, b.top, w, h);
        ctx.lineWidth = 1;
        for (const r of divs) {
          if (r > 0 && r < 1) {
            ctx.setLineDash(r === 0.5 ? [] : [3, 3]);
            line(b.left, b.top + h * r, b.right, b.top + h * r);
            line(b.left + w * r, b.top, b.left + w * r, b.bottom);
          }
        }
        ctx.setLineDash([]);
        // Main diagonals & Gann 1x2 / 2x1 lines
        line(b.left, b.top, b.right, b.bottom);
        line(b.left, b.bottom, b.right, b.top);
        if (d.type !== 'gannbox') {
          // Inscribed diamond and ellipse/circle
          const mx = (b.left + b.right) / 2, my = (b.top + b.bottom) / 2;
          ctx.beginPath();
          ctx.moveTo(mx, b.top); ctx.lineTo(b.right, my); ctx.lineTo(mx, b.bottom); ctx.lineTo(b.left, my);
          ctx.closePath(); ctx.stroke();
          ctx.beginPath();
          ctx.ellipse(mx, my, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          line(b.left, b.bottom, b.right, b.top + h * 0.5);
          line(b.left, b.bottom, b.left + w * 0.5, b.top);
          line(b.left, b.top, b.right, b.top + h * 0.5);
          line(b.left, b.top, b.left + w * 0.5, b.bottom);
        }
        ctx.restore();
        break;
      }
      case 'gannfan': {
        const rays = this._gannFanRays(d);
        if (!rays) break;
        ctx.save();
        for (const r of rays) {
          const [ex1, ey1, ex2, ey2] = extend(r.x1, r.y1, r.x2, r.y2, false);
          ctx.lineWidth = r.main ? 1.8 : 1;
          ctx.setLineDash(r.main ? [] : [4, 3]);
          line(ex1, ey1, ex2, ey2);
          ctx.fillStyle = d.color;
          ctx.fillText(r.label, r.x1 + (r.x2 - r.x1) * 0.75 + 4, r.y1 + (r.y2 - r.y1) * 0.75 - 2);
        }
        ctx.restore();
        break;
      }
      case 'measure': {
        const up = d.p2.price >= d.p1.price;
        const col = up ? '#4FA3F7' : '#EC5246';
        ctx.fillStyle = rgba(col, 0.15);
        ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        line(mx, y1, mx, y2);
        line(x1, my, x2, my);
        const dp = d.p2.price - d.p1.price;
        const pct = d.p1.price ? (dp / d.p1.price) * 100 : 0;
        const nb = Math.round(this.logicalFromTime(d.p2.time) - this.logicalFromTime(d.p1.time));
        const secs = Math.abs(d.p2.time - d.p1.time);
        const dur = secs >= 86400 ? t('draw.durD', { n: Math.round(secs / 86400) })
          : secs >= 3600 ? t('draw.durH', { n: Math.round(secs / 3600) }) : t('draw.durM', { n: Math.round(secs / 60) });
        this._label(ctx, `${dp >= 0 ? '+' : ''}${this.formatPrice(dp)} (${pct >= 0 ? '+' : ''}${fixed(pct, 2)}%)\n${t('draw.measure', { n: nb, dur })}`,
          mx, up ? Math.min(y1, y2) - 22 : Math.max(y1, y2) + 22, col);
        break;
      }
      case 'long': case 'short': {
        // While it's being placed there's no stop yet: preview it at 1:1, where it will start.
        const stopPrice = d.p3 ? d.p3.price : d.p1.price - (d.p2.price - d.p1.price);
        const y3 = this._y(stopPrice);
        if (y3 == null) break;
        const left = Math.min(x1, x2), w = Math.abs(x2 - x1);
        ctx.fillStyle = 'rgba(52, 184, 134, 0.2)';
        ctx.fillRect(left, Math.min(y1, y2), w, Math.abs(y2 - y1));
        ctx.fillStyle = 'rgba(236, 82, 70, 0.2)';
        ctx.fillRect(left, Math.min(y1, y3), w, Math.abs(y3 - y1));
        ctx.strokeStyle = '#8E8A82';
        ctx.lineWidth = 1;
        line(left, y1, left + w, y1);
        const entry = d.p1.price, target = d.p2.price, stop = stopPrice;
        const pct = (p) => `${p >= entry ? '+' : ''}${fixed(((p - entry) / entry) * 100, 2)}%`;
        const rr = Math.abs(stop - entry) ? Math.abs(target - entry) / Math.abs(stop - entry) : 0;
        const cx = left + w / 2;
        if (d.labels === false) break; // labels turned off from the drawing's toolbar
        this._label(ctx, t('draw.target', { price: this.formatPrice(target), pct: pct(target) }), cx, y2 + (y2 < y1 ? -14 : 14), '#34B886');
        this._label(ctx, t('draw.stop', { price: this.formatPrice(stop), pct: pct(stop) }), cx, y3 + (y3 < y1 ? -14 : 14), '#EC5246');
        this._label(ctx, t(d.type === 'long' ? 'draw.longRR' : 'draw.shortRR', { rr: fixed(rr, 2) }), cx, y1, '#34373C');
        break;
      }
      default: break;
    }
    this._drawLineLabel(ctx, d, size);
    if (active) for (const [, hx, hy] of this._handles(d)) this._handle(ctx, hx, hy, d.color);
  }

  /** A line's or shape's own label (set in the point editor, issue #6), in its color, beside it. */
  _drawLineLabel(ctx, d, size) {
    if (!d.label || d.labels === false || !LABEL_TOOLS.has(d.type)) return;
    const x1 = this._x(d.p1.time), y1 = this._y(d.p1.price);
    const x2 = this._x(d.p2.time), y2 = this._y(d.p2.price);
    // Where along the drawing (issue #18): 'left' | 'center' | 'right' ('top' / 'middle' / 'bottom'
    // on a vertical line, stored as the same three values); each type has its own default.
    const pos = ['left', 'center', 'right'].includes(d.labelPos) ? d.labelPos : labelPosDefault(d.type);
    const ALIGN = { left: 'left', center: 'center', right: 'right' };
    let x, y, align = ALIGN[pos], base = 'bottom';
    const along = (a, b) => (pos === 'left' ? a + 8 : pos === 'right' ? b - 8 : (a + b) / 2);
    switch (d.type) {
      case 'hline': x = along(0, size.width); y = y1 - 4; break;
      case 'hray': if (x1 == null) return; x = along(x1, size.width); y = y1 - 4; break;
      case 'vline':
        if (x1 == null) return;
        x = x1 + 6; align = 'left';
        if (pos === 'left') { y = 16; base = 'top'; } else if (pos === 'right') y = size.height - 16; else { y = size.height / 2; base = 'middle'; }
        break;
      case 'rect': if (x1 == null || x2 == null || y2 == null) return; x = along(Math.min(x1, x2) - 4, Math.max(x1, x2) + 4); y = Math.min(y1, y2) - 4; break;
      default: { // lines: above the line, at its left end, middle or right end
        if (x1 == null || x2 == null || y2 == null) return;
        const [l, r] = x1 <= x2 ? [[x1, y1], [x2, y2]] : [[x2, y2], [x1, y1]];
        if (pos === 'left') { x = l[0] + 6; y = l[1] - 6; } else if (pos === 'right') { x = r[0] - 6; y = r[1] - 6; } else { x = (x1 + x2) / 2; y = (y1 + y2) / 2 - 6; }
      }
    }
    if (y1 == null || y == null) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.font = '600 12px -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = align;
    ctx.textBaseline = base;
    ctx.shadowColor = this.theme.bg;
    ctx.shadowBlur = 4;
    ctx.fillStyle = d.color;
    ctx.fillText(d.label, x, y);
    ctx.restore();
  }

  _handle(ctx, x, y, color) {
    ctx.setLineDash([]); // a dashed or dotted line's handles are still solid circles
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = this.theme.bg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
}
