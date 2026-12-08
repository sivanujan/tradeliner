// Sweep & Trend — Wickline port of the Pine v6 strategy
// (derived from BigBeluga's Smart Money Bull/Bear Trap Detector, CC BY-NC-SA 4.0, and NJ_Algo's Dynamic RSI Trend, MPL 2.0).
// Non-commercial use only. Regime = adaptive smoothed-RSI trend; trigger = liquidity sweep of a recent pivot
// (wick through, close back) in the regime's direction, or a regime flip. Stop beyond the sweep wick, fixed R:R target,
// exit on regime flip. The open trade is simulated bar by bar so stop/target stay fixed like Pine's `var` levels.
strategy('Sweep & Trend', { capital: 100, size: { percent: 10 }, commission: 0.05, slippage: 0.02 });

const rsiLen = input('RSI length', 14), rsiSmooth = input('RSI smoothing', 20), atrSmooth = input('Volatility smoothing', 50);
const thr1 = input('Threshold 1', 54), thr2 = input('Threshold 2', 45);
const pLegs = input('Pivot strength (bars each side)', 5), zLen = input('Zone life (bars)', 40), vThresh = input('High volume multiplier', 1.2);
const minRank = input('Minimum rank to trade', 'C', { options: ['C', 'B', 'A'] }), flipEntry = input('Also enter when regime flips', true);
const rr = input('Reward : risk', 2.0), stopBuf = input('Stop buffer (ATR)', 0.25), maxStop = input('Max stop distance (ATR)', 3.0);
const exitFlip = input('Exit when regime flips', true), longOn = input('Longs', true), shortOn = input('Shorts', true);
const minRk = minRank === 'A' ? 3 : minRank === 'B' ? 2 : 1;

// Regime
const rsi = ta.rsi(close, rsiLen), sRsi = ta.ema(rsi, rsiSmooth);
const rsiTR = sRsi.map((v, i) => (i > 0 ? Math.abs(v - sRsi[i - 1]) : NaN));
const rsiATR = ta.rma(rsiTR, 14), avgATR = ta.sma(rsiATR, atrSmooth);
const t1 = [], t2 = [];
for (let i = 0; i < n; i++) {
  const d = Number.isFinite(rsiATR[i] - avgATR[i]) ? rsiATR[i] - avgATR[i] : 0;
  t1.push(Math.max(0, Math.min(100, thr1 + d * 4))); t2.push(Math.max(0, Math.min(100, thr2 + d * 4)));
}
const xUp = (i, t) => sRsi[i] > t[i] && sRsi[i - 1] <= t[i - 1], xDn = (i, t) => sRsi[i] < t[i] && sRsi[i - 1] >= t[i - 1];
const trend = new Array(n).fill(0);
for (let i = 1; i < n; i++) {
  trend[i] = trend[i - 1];
  if (xUp(i, t1) || xUp(i, t2)) trend[i] = 1; else if (xDn(i, t2) || xDn(i, t1)) trend[i] = -1;
}

const vMa = ta.sma(volume, 20), atr = ta.atr(14), lo10 = ta.lowest(low, 10), hi10 = ta.highest(high, 10);
const isPH = (p) => { for (let k = p - pLegs; k <= p + pLegs; k++) if (k !== p && (k < p ? high[k] >= high[p] : high[k] > high[p])) return false; return true; };
const isPL = (p) => { for (let k = p - pLegs; k <= p + pLegs; k++) if (k !== p && (k < p ? low[k] <= low[p] : low[k] < low[p])) return false; return true; };

const stopArr = new Array(n).fill(NaN), tgtArr = new Array(n).fill(NaN);
const enterL = new Array(n).fill(false), enterS = new Array(n).fill(false), closeL = new Array(n).fill(false), closeS = new Array(n).fill(false);
const sweepUp = new Array(n).fill(false), sweepDn = new Array(n).fill(false);
let levels = [], pos = 0, pend = null, lv = { s: NaN, t: NaN };

for (let i = 1; i < n; i++) {
  // engine mirror: next-bar-open orders, then stop/target
  if (pend) { if (pend.type === 'close') pos = 0; else pos = pend.dir; pend = null; }
  if (pos) {
    const s = stopArr[i - 1], t = tgtArr[i - 1];
    if (Number.isFinite(s) && (pos === 1 ? low[i] <= s : high[i] >= s)) pos = 0;
    else if (Number.isFinite(t) && (pos === 1 ? high[i] >= t : low[i] <= t)) pos = 0;
  }
  // pivots confirmed on this bar
  const p = i - pLegs;
  if (p - pLegs >= 0) {
    if (isPH(p)) levels.push({ price: high[p], b: p, hi: true, trig: false });
    if (isPL(p)) levels.push({ price: low[p], b: p, hi: false, trig: false });
  }
  let bull = false, bear = false;
  for (let k = levels.length - 1; k >= 0; k--) {
    const L = levels[k], age = i - L.b;
    if (L.trig || age > zLen) { levels.splice(k, 1); continue; }
    const hit = L.hi ? high[i] > L.price && close[i] < L.price : low[i] < L.price && close[i] > L.price;
    if (!hit) continue;
    L.trig = true;
    const ageT = age <= zLen / 3 ? 2 : age <= (2 * zLen) / 3 ? 1 : 0, volT = volume[i] > vMa[i] * vThresh ? 2 : volume[i] > vMa[i] ? 1 : 0;
    const pts = ageT + volT, rk = pts >= 3 ? 3 : pts === 2 ? 2 : 1;
    const aligned = L.hi ? trend[i] === -1 : trend[i] === 1;
    if (aligned && rk >= minRk && (L.hi ? shortOn : longOn)) { if (L.hi) bear = true; else bull = true; }
  }
  sweepUp[i] = bull; sweepDn[i] = bear;
  const ready = Number.isFinite(atr[i]) && Number.isFinite(sRsi[i]);
  const flipL = trend[i] === 1 && trend[i - 1] !== 1, flipS = trend[i] === -1 && trend[i - 1] !== -1;
  const goL = longOn && ready && trend[i] === 1 && (bull || (flipEntry && flipL));
  const goS = shortOn && ready && trend[i] === -1 && (bear || (flipEntry && flipS));
  if (goL && pos <= 0) {
    let stp = Math.max((bull ? low[i] : lo10[i]) - stopBuf * atr[i], close[i] - maxStop * atr[i]);
    if (stp >= close[i]) stp = close[i] - 2 * atr[i];
    lv = { s: stp, t: close[i] + rr * (close[i] - stp) }; enterL[i] = true; pend = { dir: 1 };
  } else if (goS && pos >= 0) {
    let stp = Math.min((bear ? high[i] : hi10[i]) + stopBuf * atr[i], close[i] + maxStop * atr[i]);
    if (stp <= close[i]) stp = close[i] + 2 * atr[i];
    lv = { s: stp, t: close[i] - rr * (stp - close[i]) }; enterS[i] = true; pend = { dir: -1 };
  } else if (exitFlip && ((pos > 0 && trend[i] === -1) || (pos < 0 && trend[i] === 1))) {
    if (pos > 0) closeL[i] = true; else closeS[i] = true; pend = { type: 'close' };
  }
  if (pos || pend) { stopArr[i] = lv.s; tgtArr[i] = lv.t; }
}

strategy.close('Long', closeL); strategy.close('Short', closeS);
strategy.entry('Long', 'long', enterL); strategy.entry('Short', 'short', enterS);
strategy.exit({ stopPrice: stopArr, limitPrice: tgtArr });

const tl = ta.ema(close, 21), col = trend.map((t) => (t === 1 ? '#00F5D4' : t === -1 ? '#FF2E63' : '#888888'));
plot(tl, { title: 'Trend line', color: col, width: 2 });
plot(stopArr, { title: 'Stop', color: '#FF2E63', style: 'dots' });
plot(tgtArr, { title: 'Target', color: '#00F5D4', style: 'dots' });
marker(enterL, { position: 'below', shape: 'up', color: '#00F5D4', text: 'L' });
marker(enterS, { position: 'above', shape: 'down', color: '#FF2E63', text: 'S' });
