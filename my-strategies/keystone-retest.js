// Keystone Retest — Wickline port of the Pine v6 strategy (built for daily charts).
//   TIDE   21/55 EMA ribbon sets the direction (weekly filter not ported: it is off by default).
//   WALL   zones from swing points; a zone closed through flips sides once.
//   ENTRY  any one of: wall reclaim, ribbon (fast EMA) bounce, wall breakout.
//   RISK   stop beyond the last two bars (or the wall), risk-% sizing, fixed R target,
//          stop to entry after +1R, then trails the slow EMA.
// Wickline reads exit levels as arrays, so this script simulates the open trade bar by bar
// (same fill rules as Wickline's engine: next-bar open entries, stop checked before target).
strategy('Keystone Retest', { capital: 100, commission: 0.05, slippage: 0.02 });

const fastLen = input('Fast EMA', 21), slowLen = input('Slow EMA', 55);
const pivLen = input('Swing length', 3), maxAge = input('Zone lifetime (bars)', 300), maxZones = input('Most zones kept', 20);
const breakBuf = input('Break needs a close beyond by (ATR)', 0.10);
const direction = input('Direction', 'Both', { options: ['Both', 'Long only', 'Short only'] });
const useWall = input('Wall reclaim', true), usePull = input('Ribbon bounce', true), useBreak = input('Wall breakout', true);
const useFlip = input('Reverse on an opposite signal', true), maxSweep = input('Deepest sweep past a zone (ATR)', 1.5);
const riskPct = input('Risk per trade (% of equity)', 1), maxLev = input('Largest position (x equity)', 3);
const stopBuf = input('Stop padding (ATR)', 0.20), minStop = input('Narrowest stop (ATR)', 1.0), maxStop = input('Widest stop (ATR)', 5.0);
const targetR = input('Target (R)', 2.0), guardR = input('Protect after (R)', 1.0);

const atr = ta.atr(14), fast = ta.ema(close, fastLen), slow = ta.ema(close, slowLen);
const tide = fast.map((f, i) => (f >= slow[i] ? 1 : -1));

const stopArr = new Array(n).fill(NaN), tgtArr = new Array(n).fill(NaN);
const sigDir = new Array(n).fill(0), sigRisk = new Array(n).fill(NaN);
const longMark = new Array(n).fill(false), shortMark = new Array(n).fill(false);

let zones = [];          // { top, bot, born, demand, flipped, tests, inside }
let pos = null;          // { dir, entry, firstStop, liveStop, target, guarded }
let pending = null;      // planned entry from the previous bar's close
let skipped = 0;

const isPivHigh = (p) => { for (let k = p - pivLen; k <= p + pivLen; k++) if (k !== p && (k < p ? high[k] >= high[p] : high[k] > high[p])) return false; return true; };
const isPivLow = (p) => { for (let k = p - pivLen; k <= p + pivLen; k++) if (k !== p && (k < p ? low[k] <= low[p] : low[k] < low[p])) return false; return true; };

for (let i = 1; i < n; i++) {
  // --- execution of the trade (mirrors the backtest engine) ---
  if (pending) {
    pos = { dir: pending.dir, entry: open[i], firstStop: pending.stop, liveStop: pending.stop, target: pending.target, guarded: false };
    pending = null;
  }
  if (pos) {
    const s = stopArr[i - 1], t = tgtArr[i - 1], L = pos.dir === 1;
    if (Number.isFinite(s) && (L ? low[i] <= s : high[i] >= s)) pos = null;
    else if (Number.isFinite(t) && (L ? high[i] >= t : low[i] <= t)) pos = null;
  }
  const a = atr[i];
  if (!Number.isFinite(a)) continue;

  // --- 1. update zones: break, flip, expire, count tests ---
  let brokeUp = false, brokeDown = false;
  for (let k = zones.length - 1; k >= 0; k--) {
    const z = zones[k];
    const broke = z.demand ? close[i] < z.bot - a * breakBuf : close[i] > z.top + a * breakBuf;
    const expired = i - z.born > maxAge;
    if (broke && !expired) { if (z.demand) brokeDown = true; else brokeUp = true; }
    if (broke && !z.flipped && !expired) { z.demand = !z.demand; z.flipped = true; z.born = i; z.tests = 0; z.inside = true; }
    else if (broke || expired) zones.splice(k, 1);
    else { const inNow = high[i] >= z.bot && low[i] <= z.top; if (inNow && !z.inside) z.tests++; z.inside = inNow; }
  }
  // --- 2. new zones from confirmed swings ---
  const addZone = (top, bot, demand) => {
    if (zones.some((z) => z.demand === demand && top >= z.bot && bot <= z.top)) return;
    zones.push({ top, bot, born: i, demand, flipped: false, tests: 0, inside: high[i] >= bot && low[i] <= top });
    if (zones.length > maxZones) zones.shift();
  };
  const p = i - pivLen;
  if (p - pivLen >= 0) {
    if (isPivHigh(p)) { const ph = high[p], body = Math.max(open[p], close[p]); addZone(ph, Math.max(Math.min(body, ph - a * 0.15), ph - a), false); }
    if (isPivLow(p)) { const pl = low[p], body = Math.min(open[p], close[p]); addZone(Math.min(Math.max(body, pl + a * 0.15), pl + a), pl, true); }
  }
  // --- trigger and setup ---
  const upBar = close[i] > open[i] || close[i] > close[i - 1];
  const downBar = close[i] < open[i] || close[i] < close[i - 1];
  const longTip = Math.min(low[i], low[i - 1]), shortTip = Math.max(high[i], high[i - 1]);
  let longWall = NaN, shortWall = NaN, longEdge = NaN, shortEdge = NaN;
  for (const z of zones) {
    const usable = i - z.born > 1;
    if (z.demand) {
      if (usable && longTip <= z.top && close[i] > z.top && longTip >= z.bot - a * maxSweep && (Number.isNaN(longEdge) || z.top > longEdge)) { longEdge = z.top; longWall = z.bot; }
    } else if (usable && shortTip >= z.bot && close[i] < z.bot && shortTip <= z.top + a * maxSweep && (Number.isNaN(shortEdge) || z.bot < shortEdge)) { shortEdge = z.bot; shortWall = z.top; }
  }
  const wallLong = useWall && upBar && !Number.isNaN(longWall), wallShort = useWall && downBar && !Number.isNaN(shortWall);
  const pullLong = usePull && upBar && low[i] <= fast[i] && close[i] > fast[i];
  const pullShort = usePull && downBar && high[i] >= fast[i] && close[i] < fast[i];
  const breakLong = useBreak && brokeUp && close[i] > open[i], breakShort = useBreak && brokeDown && close[i] < open[i];
  const longSetup = direction !== 'Short only' && tide[i] === 1 && (wallLong || pullLong || breakLong);
  const shortSetup = direction !== 'Long only' && tide[i] === -1 && (wallShort || pullShort || breakShort);
  const signal = longSetup ? 1 : shortSetup ? -1 : 0;

  // --- entry ---
  let fired = 0;
  const flat = !pos, opposite = pos && signal !== 0 && signal !== pos.dir;
  if (signal !== 0 && (flat || (useFlip && opposite))) {
    const dir = signal;
    const edge = dir === 1 ? (wallLong ? Math.min(longTip, longWall) : longTip) : (wallShort ? Math.max(shortTip, shortWall) : shortTip);
    const dist = Math.max(dir * (close[i] - edge) + a * stopBuf, a * minStop);
    const stop = close[i] - dir * dist, risk = Math.abs(close[i] - stop);
    if (risk > a * maxStop) skipped++;
    else {
      const target = close[i] + dir * risk * targetR;
      pending = { dir, stop, target };
      sigDir[i] = dir; sigRisk[i] = risk; stopArr[i] = stop; tgtArr[i] = target; fired = dir;
      if (dir === 1) longMark[i] = true; else shortMark[i] = true;
    }
  }
  // --- manage the open trade ---
  if (pos && fired === 0) {
    const dir = pos.dir, oneR = Math.abs(pos.entry - pos.firstStop) || 1e-12, best = dir === 1 ? high[i] : low[i];
    if (dir * (best - pos.entry) >= oneR * guardR) pos.guarded = true;
    if (pos.guarded) {
      pos.liveStop = dir === 1 ? Math.max(pos.liveStop, pos.entry) : Math.min(pos.liveStop, pos.entry);
      const follow = slow[i] - dir * a * stopBuf;
      if (dir * (close[i] - follow) > 0) pos.liveStop = dir === 1 ? Math.max(pos.liveStop, follow) : Math.min(pos.liveStop, follow);
    }
    stopArr[i] = pos.liveStop; tgtArr[i] = pos.target;
  }
}

strategy.exit({ stopPrice: stopArr, limitPrice: tgtArr });
strategy.onBar((i, s) => {
  const d = sigDir[i]; if (!d) return;
  const eq = s.equity, qty = Math.min(eq * riskPct / 100 / sigRisk[i], eq * maxLev * 0.98 / close[i]);
  if (qty > 0) d === 1 ? s.long('Long', { qty }) : s.short('Short', { qty });
});

const tone = tide.map((t) => (t === 1 ? '#4FD1C5' : '#FF6B7A'));
const pf = plot(fast, { title: 'Fast EMA', color: tone, width: 2 });
const ps = plot(slow, { title: 'Slow EMA', color: tone });
fill(pf, ps, { color: 'rgba(142, 142, 147, 0.08)' });
plot(stopArr, { title: 'Stop', color: '#FF6B7A', style: 'dots' });
plot(tgtArr, { title: 'Target', color: '#4FD1C5', style: 'dots' });
marker(longMark, { position: 'below', shape: 'up', color: '#4FD1C5', text: 'L' });
marker(shortMark, { position: 'above', shape: 'down', color: '#FF6B7A', text: 'S' });
log(`Skipped (stop too wide): ${skipped}`);
