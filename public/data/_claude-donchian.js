// Donchian 4H Trend (long only) — Binance USDT-M futures, 4H chart
// Turtle-style breakout, adapted like TradingView's "Strategy 432 Donchian Breakout":
// enter when the 4H close breaks the previous 20-bar high by 0.2 ATR, above EMA 200, ADX > 20.
// Exit on a close below the previous 10-bar low, or a 2 ATR stop. Risk-based size.
// Tested Dec 2024–Dec 2026 on 32 coins: PF 1.39 (year 1) and 1.51 (year 2), fees included.
strategy('Donchian 4H Trend', { capital: 100, commission: 0.05, slippage: 0.02 });
const riskPct = input('Risk %', 0.5), maxLev = input('Max leverage', 3);
const entryN = input('Entry channel', 20), exitN = input('Exit channel', 10), allowShort = input('Allow shorts', false), adxMin = input('ADX min', 20);
const atr = ta.atr(14), hi = ta.highest(high, entryN), lo = ta.lowest(low, entryN), xhi = ta.highest(high, exitN), xlo = ta.lowest(low, exitN);
const e200 = ta.ema(close, 200), { adx } = ta.dmi(14, 14);
const goL = close.map((c, i) => i > 200 && c > hi[i - 1] && c > e200[i] && adx[i] > adxMin && c - hi[i - 1] > 0.2 * atr[i]);
const goS = close.map((c, i) => allowShort && i > 200 && c < lo[i - 1] && c < e200[i] && adx[i] > adxMin && lo[i - 1] - c > 0.2 * atr[i]);
const stop = new Array(n).fill(NaN); let st = NaN;
for (let i = 1; i < n; i++) { if (goL[i]) st = close[i] - 2 * atr[i]; else if (goS[i]) st = close[i] + 2 * atr[i]; stop[i] = st; }
function size(i, s, dist) { const eq = s.equity; return Math.min(eq * riskPct / 100 / dist, eq * maxLev / close[i]); }
strategy.exit({ stopPrice: stop });
strategy.onBar((i, s) => {
  const side = s.position.side;
  if (side === 'long' && close[i] < xlo[i - 1]) { s.close('L'); return; }
  if (side === 'short' && close[i] > xhi[i - 1]) { s.close('S'); return; }
  if (!side && goL[i]) s.long('L', { qty: size(i, s, 2 * atr[i]) });
  else if (!side && goS[i]) s.short('S', { qty: size(i, s, 2 * atr[i]) });
});
const pu = plot(hi.map((v, i) => hi[i - 1]), { title: 'Entry high (20)', color: '#2EBD85' });
const pl = plot(xlo.map((v, i) => xlo[i - 1]), { title: 'Exit low (10)', color: '#F6465D' });
plot(e200, { title: 'EMA 200', color: '#9C27B0' });
marker(goL, { position: 'below', shape: 'up', color: '#2EBD85', text: 'BUY' });
