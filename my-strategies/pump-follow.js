// Pump Follow (1H chart strategy matching Wickline's Pump Scanner rule)
// Enters long on the next bar's open after a >=20% 24-bar move on >=3x 7-day average quote volume,
// with a 72-bar cooldown, 2*ATR stop, 1.5R target, 24-bar time stop, and 1% risk sizing capped at 3x.

const accountSize = input('Account size (USDT)', 100, { min: 1, step: 10 });
const riskPct = input('Risk per trade (%)', 1, { min: 0.1, max: 100, step: 0.1 });
const maxLeverage = input('Max leverage (x)', 3, { min: 1, max: 5, step: 1 });
const pumpPct = input('Min 24-bar pump (%)', 20, { min: 1, max: 500, step: 1 });
const volMult = input('Min volume mult (x)', 3, { min: 0.5, max: 50, step: 0.5 });
const cooldownBars = input('Cooldown (bars)', 72, { min: 0, max: 500, step: 1 });
const timeStopBars = input('Time stop (bars)', 24, { min: 1, max: 200, step: 1 });

strategy('Pump Follow', { capital: accountSize, commission: 0.05, slippage: 0.02 });

const atr14 = ta.atr(14);
const quoteVol = close.map((c, i) => c * volume[i]);
const prefixQVol = new Array(n + 1).fill(0);
for (let i = 0; i < n; i++) prefixQVol[i + 1] = prefixQVol[i] + (Number.isFinite(quoteVol[i]) ? quoteVol[i] : 0);

const entryMark = new Array(n).fill(false);
const slPlot = new Array(n).fill(NaN);
const tpPlot = new Array(n).fill(NaN);
const signalSl = new Array(n).fill(NaN);

let lastFired = -1e9;
let activeTrade = null; // { sl, tp, entryBar }

for (let i = 0; i < n; i++) {
  if (activeTrade) {
    slPlot[i] = activeTrade.sl;
    tpPlot[i] = activeTrade.tp;
    if (i >= activeTrade.entryBar) {
      const hitSl = open[i] <= activeTrade.sl || low[i] <= activeTrade.sl;
      const hitTp = open[i] >= activeTrade.tp || high[i] >= activeTrade.tp;
      const timedOut = i - activeTrade.entryBar >= timeStopBars;
      if (hitSl || hitTp || timedOut) activeTrade = null;
    }
  }

  if (i < 192 || i - lastFired < cooldownBars) continue;
  const a = atr14[i];
  if (!Number.isFinite(a) || a <= 0 || !(close[i - 24] > 0)) continue;

  const ret24 = close[i] / close[i - 24] - 1;
  if (ret24 < pumpPct / 100) continue;

  const vol24 = prefixQVol[i + 1] - prefixQVol[i - 23];
  const avg7 = (prefixQVol[i - 24] - prefixQVol[i - 192]) / 7;
  if (!(avg7 > 0) || vol24 < volMult * avg7) continue;

  lastFired = i;
  if (activeTrade) continue;

  const sl = close[i] - 2 * a;
  const risk = close[i] - sl;
  if (!(risk > 0) || !(sl > 0)) continue;
  const tp = close[i] + 1.5 * risk;

  entryMark[i] = true;
  signalSl[i] = sl;
  slPlot[i] = sl;
  tpPlot[i] = tp;
  activeTrade = { sl, tp, entryBar: i + 1 };
}

strategy.exit({ stopPrice: slPlot, limitPrice: tpPlot });

strategy.onBar((i, s) => {
  if (s.position.side && s.position.barsInTrade >= timeStopBars) {
    s.close(null, { comment: 'Time stop' });
    return;
  }
  if (s.position.side || !entryMark[i]) return;

  const eq = s.equity;
  const px = close[i];
  const stopDist = px - signalSl[i];
  if (!(eq > 0) || !(px > 0) || !(stopDist > 0)) return;

  const qty = Math.min((eq * (riskPct / 100)) / stopDist, (eq * maxLeverage) / px);
  if (qty > 0 && Number.isFinite(qty)) s.long('Pump', { qty });
});

plot(slPlot, { title: 'Stop', color: '#F6465D', style: 'dots', width: 2 });
plot(tpPlot, { title: 'Target', color: '#2EBD85', style: 'dots', width: 2 });
marker(entryMark, { position: 'below', shape: 'up', color: '#2EBD85', text: 'PUMP' });
