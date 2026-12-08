// Score Scalper v1 — 5m / 15m / 30m crypto futures
// பல விதிகளுக்குப் புள்ளி கொடுத்து (score), போதுமான புள்ளி வந்தால் மட்டும் entry.
// ATR அடிப்படையில் SL, R:R அடிப்படையில் TP, நேர வரம்பு (time stop).
// Binance Futures taker fee ≈ 0.05% ஒவ்வொரு fill-க்கும் — commission-ல் சேர்க்கப்பட்டுள்ளது.

strategy('Score Scalper v1', { capital: 1000, size: { percent: 100 }, commission: 0.05, slippage: 0.02 });

// ---- Settings ----
const minScore   = input('Min score (out of 7)', 5, { min: 3, max: 7 });
const adxMin     = input('ADX min (trend filter)', 20, { min: 0 });
const atrLen     = input('ATR length', 14, { min: 2 });
const slAtr      = input('Stop = ATR x', 1.5, { min: 0.5, step: 0.1 });
const rr         = input('Target R:R', 2, { min: 0.5, step: 0.1 });
const maxBars    = input('Time stop (bars, 0 = off)', 24, { min: 0 });
const minAtrPct  = input('Min ATR % (skip dead markets)', 0.15, { min: 0, step: 0.05 });
const allowShort = input('Allow shorts', true);

// ---- Indicators ----
const ema21  = ta.ema(close, 21);
const ema50  = ta.ema(close, 50);
const ema200 = ta.ema(close, 200);
const st     = ta.supertrend(3, 10);
const m      = ta.macd(close, 12, 26, 9);
const r      = ta.rsi(close, 14);
const vw     = ta.vwap();
const volMa  = ta.sma(volume, 20);
const { adx } = ta.dmi(14, 14);
const atr    = ta.atr(atrLen);

// ---- Score: each rule gives +1 ----
const longScore = close.map((c, i) => {
  if (i < 200) return 0;
  let s = 0;
  if (ema21[i] > ema50[i]) s++;
  if (c > ema200[i]) s++;
  if (st.direction[i] === 1) s++;
  if (m.hist[i] > 0 && m.hist[i] > m.hist[i - 1]) s++;
  if (r[i] > 50 && r[i] < 70) s++;
  if (c > vw[i]) s++;
  if (volume[i] > volMa[i] * 1.2 && c > open[i]) s++;
  return s;
});
const shortScore = close.map((c, i) => {
  if (i < 200) return 0;
  let s = 0;
  if (ema21[i] < ema50[i]) s++;
  if (c < ema200[i]) s++;
  if (st.direction[i] === -1) s++;
  if (m.hist[i] < 0 && m.hist[i] < m.hist[i - 1]) s++;
  if (r[i] < 50 && r[i] > 30) s++;
  if (c < vw[i]) s++;
  if (volume[i] > volMa[i] * 1.2 && c < open[i]) s++;
  return s;
});

// ---- Filters ----
const tradable = close.map((c, i) => adx[i] > adxMin && (atr[i] / c) * 100 >= minAtrPct);

// Enter only when the score FIRST reaches the threshold (not every bar)
const goLong  = longScore.map((s, i) => tradable[i] && s >= minScore && longScore[i - 1] < minScore && shortScore[i] <= 2);
const goShort = shortScore.map((s, i) => allowShort && tradable[i] && s >= minScore && shortScore[i - 1] < minScore && longScore[i] <= 2);

// ---- ATR stop & target, fixed at the signal bar ----
const longStop = new Array(n).fill(NaN), longTp = new Array(n).fill(NaN);
const shortStop = new Array(n).fill(NaN), shortTp = new Array(n).fill(NaN);
let ls = NaN, lt = NaN, ss = NaN, stp = NaN;
for (let i = 0; i < n; i++) {
  if (!Number.isNaN(ls) && (low[i] <= ls || high[i] >= lt)) { ls = NaN; lt = NaN; }   // trade finished
  if (!Number.isNaN(ss) && (high[i] >= ss || low[i] <= stp)) { ss = NaN; stp = NaN; }
  if (goShort[i]) { ls = NaN; lt = NaN; }
  if (goLong[i])  { ss = NaN; stp = NaN; }
  if (goLong[i] && Number.isNaN(ls)) { const risk = atr[i] * slAtr; ls = close[i] - risk; lt = close[i] + risk * rr; }
  if (goShort[i] && Number.isNaN(ss)) { const risk = atr[i] * slAtr; ss = close[i] + risk; stp = close[i] - risk * rr; }
  longStop[i] = ls; longTp[i] = lt; shortStop[i] = ss; shortTp[i] = stp;
}

// ---- Orders ----
strategy.entry('Long', 'long', goLong, { comment: 'Score L' });
strategy.entry('Short', 'short', goShort, { comment: 'Score S' });
strategy.exit({ from: 'Long', stopPrice: longStop, limitPrice: longTp });
strategy.exit({ from: 'Short', stopPrice: shortStop, limitPrice: shortTp });

// Time stop: a scalp that goes nowhere gets closed
strategy.onBar((i, s) => {
  if (maxBars > 0 && s.position.side && s.position.barsInTrade >= maxBars) s.close(null, { comment: 'Time' });
});

// ---- Chart ----
plot(ema50, { title: 'EMA 50', color: '#FF9800' });
plot(ema200, { title: 'EMA 200', color: '#9C27B0' });
plot(longStop, { title: 'Long SL', color: '#F23645', style: 'dots' });
plot(longTp, { title: 'Long TP', color: '#089981', style: 'dots' });
plot(shortStop, { title: 'Short SL', color: '#F23645', style: 'dots' });
plot(shortTp, { title: 'Short TP', color: '#089981', style: 'dots' });
marker(goLong, { position: 'below', shape: 'up', color: '#089981', text: 'L' });
marker(goShort, { position: 'above', shape: 'down', color: '#F23645', text: 'S' });
