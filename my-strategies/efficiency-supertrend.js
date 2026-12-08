// Efficiency SuperTrend — Wickline port of blitz_algo's Pine v6 strategy (MPL 2.0).
// Efficiency Ratio (ER) drives a KAMA-style baseline, ER-scaled SuperTrend bands,
// and an entry gate (ER >= min, with a late-entry window). Exit = opposite flip.
strategy('Efficiency SuperTrend', { capital: 100, size: { percent: 50 }, commission: 0.05, slippage: 0.02 });

const erLen = input('Efficiency Length', 14, { min: 3 }), atrLen = input('ATR Length', 14, { min: 1 });
const baseMult = input('Base Band Multiplier', 2.5, { step: 0.1 });
const chopScale = input('Band Scale in Chop (ER = 0)', 1.30, { step: 0.05 });
const trendScale = input('Band Scale in Trend (ER = 1)', 0.75, { step: 0.05 });
const minER = input('Minimum Efficiency to Enter', 0.25, { min: 0, max: 1, step: 0.01 });
const windowBars = input('Late Entry Window (bars)', 3, { min: 0, max: 20 });
const side = input('Trade Direction', 'Long & Short', { options: ['Long & Short', 'Long Only', 'Short Only'] });
const allowLong = side !== 'Short Only', allowShort = side !== 'Long Only';

// Efficiency Ratio
const erRaw = close.map((c, i) => {
  if (i < erLen) return 0;
  let path = 0; for (let k = i - erLen + 1; k <= i; k++) path += Math.abs(close[k] - close[k - 1]);
  return path > 0 ? Math.abs(c - close[i - erLen]) / path : 0;
});
const er = ta.ema(erRaw, 3).map((v) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0)));

// KAMA-style baseline on hl2
const fastSC = 2 / 3, slowSC = 2 / 31;
const basis = new Array(n).fill(NaN);
for (let i = 0; i < n; i++) {
  const sc = Math.pow(er[i] * (fastSC - slowSC) + slowSC, 2);
  basis[i] = i === 0 || !Number.isFinite(basis[i - 1]) ? hl2[i] : basis[i - 1] + sc * (hl2[i] - basis[i - 1]);
}

// ER-scaled SuperTrend
const atr = ta.atr(atrLen);
const upper = new Array(n).fill(NaN), lower = new Array(n).fill(NaN), dir = new Array(n).fill(1), st = new Array(n).fill(NaN);
for (let i = 0; i < n; i++) {
  const mult = baseMult * (chopScale + (trendScale - chopScale) * er[i]);
  const rawUp = basis[i] + mult * atr[i], rawDn = basis[i] - mult * atr[i];
  const prevUp = i > 0 && Number.isFinite(upper[i - 1]) ? upper[i - 1] : rawUp;
  const prevDn = i > 0 && Number.isFinite(lower[i - 1]) ? lower[i - 1] : rawDn;
  upper[i] = rawUp < prevUp || (i > 0 && close[i - 1] > prevUp) ? rawUp : prevUp;
  lower[i] = rawDn > prevDn || (i > 0 && close[i - 1] < prevDn) ? rawDn : prevDn;
  const d = i > 0 ? dir[i - 1] : 1;
  dir[i] = d === 1 ? (close[i] < lower[i] ? -1 : 1) : (close[i] > upper[i] ? 1 : -1);
  st[i] = dir[i] === 1 ? lower[i] : upper[i];
}

// Strategy logic
const flipUp = dir.map((d, i) => i > 0 && d === 1 && dir[i - 1] === -1);
const flipDn = dir.map((d, i) => i > 0 && d === -1 && dir[i - 1] === 1);
let last = -1;
const gate = dir.map((d, i) => {
  if (i > 0 && d !== dir[i - 1]) last = i;
  const ready = i > Math.max(atrLen, erLen) * 2;
  return ready && er[i] >= minER && last >= 0 && i - last <= windowBars;
});
strategy.close('Short', flipUp);
strategy.close('Long', flipDn);
strategy.entry('Long', 'long', gate.map((g, i) => g && dir[i] === 1 && allowLong));
strategy.entry('Short', 'short', gate.map((g, i) => g && dir[i] === -1 && allowShort));

// Visuals
plot(st.map((v, i) => (dir[i] === 1 ? v : NaN)), { title: 'Bull Trail', color: '#22d3a6', width: 2 });
plot(st.map((v, i) => (dir[i] === -1 ? v : NaN)), { title: 'Bear Trail', color: '#ff5c7a', width: 2 });
plot(basis, { title: 'KAMA baseline', color: '#8a8f9c' });
