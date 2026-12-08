// Liquidation Wick Reversal — Binance USDT-M futures, 1H chart
// After a fast 12-bar move, a big-volume candle with a long wick against the move
// (forced selling/buying exhausted) → trade the reversal. SL beyond the wick, TP 2R.
// Tested Dec 2025–Dec 2026, 32 coins, 1H: PF 1.38 (first half 1.60, second half 1.13).
strategy('Liquidation Wick Reversal', { capital: 100, commission: 0.05, slippage: 0.02 });
const riskPct = input('Risk %', 1), leverage = input('Leverage', 5);
const volX = input('Volume x SMA20', 3), wickBody = input('Wick / body', 2), rangeAtr = input('Candle range ATR', 1.5);
const dropAtr = input('Prior move ATR (12 bars)', 3), rr = input('Target R', 2), timeStop = input('Time stop', 16), slBuf = input('SL buffer ATR', 0.2);
const atr = ta.atr(14), vs = ta.sma(volume, 20);
const sl = new Array(n).fill(NaN), tp = new Array(n).fill(NaN), sig = new Array(n).fill(null);
let act = null;
for (let i = 21; i < n; i++) {
  if (act) { sl[i] = act.sl; tp[i] = act.tp;
    if (i >= act.e) { const L = act.d === 'long';
      if ((L && (low[i] <= act.sl || high[i] >= act.tp)) || (!L && (high[i] >= act.sl || low[i] <= act.tp)) || i - act.e >= timeStop) act = null; } }
  if (act) continue;
  const a = atr[i - 1]; if (!(a > 0)) continue;
  const rng = high[i] - low[i], body = Math.abs(close[i] - open[i]) || 1e-12;
  const lw = Math.min(open[i], close[i]) - low[i], uw = high[i] - Math.max(open[i], close[i]);
  const bigVol = vs[i - 1] > 0 && volume[i] > volX * vs[i - 1], bigBar = rng > rangeAtr * a;
  if (!bigVol || !bigBar) continue;
  const move = close[i - 1] - close[i - 13];
  let d = null;
  if (lw > wickBody * body && close[i] > low[i] + rng * 0.5 && move < -dropAtr * a) d = 'long';
  else if (uw > wickBody * body && close[i] < high[i] - rng * 0.5 && move > dropAtr * a) d = 'short';
  if (!d) continue;
  const c = close[i], s = d === 'long' ? low[i] - slBuf * a : high[i] + slBuf * a, risk = Math.abs(c - s);
  const t = d === 'long' ? c + rr * risk : c - rr * risk;
  sig[i] = d; sl[i] = s; tp[i] = t; act = { d, sl: s, tp: t, e: i + 1 };
}
strategy.exit({ stopPrice: sl, limitPrice: tp });
strategy.onBar((i, s) => {
  if (s.position.side && s.position.barsInTrade >= timeStop) { s.close(null, { comment: 'Time' }); return; }
  const d = sig[i]; if (!d || s.position.side) return;
  const dist = Math.abs(close[i] - sl[i]), eq = s.equity;
  const qty = Math.min(eq * riskPct / 100 / dist, eq * leverage / close[i]);
  if (qty > 0) d === 'long' ? s.long('L', { qty }) : s.short('S', { qty });
});
plot(sl, { title: 'SL', color: '#F6465D', style: 'dots', width: 2 });
plot(tp, { title: 'TP', color: '#2EBD85', style: 'dots', width: 2 });
marker(sig.map((d) => d === 'long'), { position: 'below', shape: 'up', color: '#2EBD85', text: 'LIQ L' });
marker(sig.map((d) => d === 'short'), { position: 'above', shape: 'down', color: '#F6465D', text: 'LIQ S' });
