// Trap Setup (Binance USDT-M Perpetual Futures, 5m / 15m)
// Detects failed range breakouts (trapped breakout traders) with locked SL/TP,
// session/volume/funding/weekend filters, and isolated-margin risk sizing.

// --- Futures Risk & Account Inputs ---
const accountSize = input('Account size (USDT)', 100, { min: 1, step: 10 });
const riskPct = input('Risk per trade (%)', 1, { min: 0.1, max: 100, step: 0.1 });
const leverage = input('Leverage (x)', 5, { min: 1, max: 125, step: 1 });

strategy('Trap Setup', { capital: accountSize, commission: 0.05, slippage: 0.02 });

// --- Setup Inputs ---
const rangeBars = input('Range lookback bars', 20, { min: 5, max: 200, step: 1 });
const minRangeAtr = input('Min range height (ATR)', 1.5, { min: 0.1, max: 20, step: 0.1 });
const maxRangeAtr = input('Max range height (ATR)', 6.0, { min: 0.5, max: 50, step: 0.5 });
const touchTol = input('Edge touch tolerance (ATR)', 0.2, { min: 0.01, max: 2, step: 0.05 });
const maxTrapBars = input('Max bars to trap', 3, { min: 1, max: 20, step: 1 });
const slBufferAtr = input('SL buffer (ATR)', 0.1, { min: 0, max: 5, step: 0.05 });
const minRR = input('Min reward:risk (TP2)', 1.5, { min: 0.1, max: 10, step: 0.1 });
const maxBarsInTrade = input('Time stop (bars)', 16, { min: 1, max: 200, step: 1 });

// --- Filter Inputs ---
const useVolFilter = input('Filter: Volume spike', true);
const volMult = input('Volume multiplier (SMA 20)', 1.3, { min: 0.5, max: 10, step: 0.1 });
const useSessionFilter = input('Filter: LK session windows', false);
const londonWindow = input('London window (LK UTC+5:30)', '13:30-16:30');
const nyWindow = input('New York window (LK UTC+5:30)', '18:30-22:30');
const allowFundingHours = input('Allow funding hours (±60m UTC)', true);
const skipWeekends = input('Skip weekends (Sat/Sun UTC)', false);
const allowLongs = input('Allow longs', true);
const allowShorts = input('Allow shorts', true);

// --- Helpers ---
function parseWindow(str, defStart, defEnd) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(String(str || ''));
  if (!m) return [defStart, defEnd];
  const s = Number(m[1]) * 60 + Number(m[2]);
  const e = Number(m[3]) * 60 + Number(m[4]);
  return [s, e];
}

function inWindow(minOfDay, startMin, endMin) {
  if (startMin <= endMin) return minOfDay >= startMin && minOfDay < endMin;
  return minOfDay >= startMin || minOfDay < endMin;
}

const [lonStart, lonEnd] = parseWindow(londonWindow, 13 * 60 + 30, 16 * 60 + 30);
const [nyStart, nyEnd] = parseWindow(nyWindow, 18 * 60 + 30, 22 * 60 + 30);

// --- Precomputed Series ---
const atr14 = ta.atr(14);
const volSma20 = ta.sma(volume, 20);
const rollHigh = ta.highest(high, rangeBars);
const rollLow = ta.lowest(low, rangeBars);

const rangeHighPlot = new Array(n).fill(NaN);
const rangeLowPlot = new Array(n).fill(NaN);
const slPlot = new Array(n).fill(NaN);
const tp1Plot = new Array(n).fill(NaN);
const tp2Plot = new Array(n).fill(NaN);
const liqPlot = new Array(n).fill(NaN);

const breakoutUpMark = new Array(n).fill(false);
const breakoutDownMark = new Array(n).fill(false);
const trapLongMark = new Array(n).fill(false);
const trapShortMark = new Array(n).fill(false);

const signalDir = new Array(n).fill(null);
const signalSl = new Array(n).fill(NaN);

// --- Summary Counters ---
let numRanges = 0;
let numBreakouts = 0;
let numTraps = 0;
let skippedVol = 0;
let skippedSession = 0;
let skippedFunding = 0;
let skippedWeekend = 0;
let skippedDir = 0;
let skippedRR = 0;
let skippedLiq = 0;

// --- State ---
let pending = null; // { dir: 'up'|'down', rangeHigh, rangeLow, bar, extreme, volOk }
let activeTrade = null; // { dir: 'long'|'short', sl, tp1, tp2, liq, entryBar }
let wasValidRange = false;

const LK_OFFSET_SEC = 19800; // UTC+5:30
const EIGHT_HOURS_SEC = 28800;

for (let i = 0; i < n; i++) {
  // 1. Update active trade levels & check simulated exit for plotting locked levels
  if (activeTrade) {
    slPlot[i] = activeTrade.sl;
    tp1Plot[i] = activeTrade.tp1;
    tp2Plot[i] = activeTrade.tp2;
    liqPlot[i] = activeTrade.liq;

    let exited = false;
    if (i >= activeTrade.entryBar) {
      if (activeTrade.dir === 'long') {
        if (open[i] <= activeTrade.sl || low[i] <= activeTrade.sl || open[i] >= activeTrade.tp2 || high[i] >= activeTrade.tp2) {
          exited = true;
        }
      } else if (open[i] >= activeTrade.sl || high[i] >= activeTrade.sl || open[i] <= activeTrade.tp2 || low[i] <= activeTrade.tp2) {
        exited = true;
      }
      if (!exited && i - activeTrade.entryBar >= maxBarsInTrade) {
        exited = true;
      }
    }
    if (exited) activeTrade = null;
  }

  // 2. Check rolling range from bars BEFORE bar i: [i - rangeBars, i - 1]
  let validRange = false;
  let rHigh = NaN;
  let rLow = NaN;
  if (i >= rangeBars) {
    const a = atr14[i - 1];
    rHigh = rollHigh[i - 1];
    rLow = rollLow[i - 1];
    const rHeight = rHigh - rLow;
    if (Number.isFinite(a) && a > 0 && rHeight >= minRangeAtr * a && rHeight <= maxRangeAtr * a) {
      const tol = touchTol * a;
      let topTouches = 0;
      let botTouches = 0;
      for (let k = i - rangeBars; k < i; k++) {
        if (high[k] >= rHigh - tol) topTouches++;
        if (low[k] <= rLow + tol) botTouches++;
      }
      if (topTouches >= 2 && botTouches >= 2) {
        validRange = true;
      }
    }
  }

  if (validRange && !wasValidRange && !pending) {
    numRanges++;
  }
  wasValidRange = validRange;

  // 3. Process pending breakout (looking for trap within maxTrapBars)
  let trappedThisBar = false;
  if (pending) {
    if (i - pending.bar > maxTrapBars) {
      pending = null;
    } else {
      // Update extreme wick while outside / on trap bar
      if (pending.dir === 'up') pending.extreme = Math.max(pending.extreme, high[i]);
      else pending.extreme = Math.min(pending.extreme, low[i]);

      rangeHighPlot[i] = pending.rangeHigh;
      rangeLowPlot[i] = pending.rangeLow;

      const closedInside = close[i] <= pending.rangeHigh && close[i] >= pending.rangeLow;
      if (closedInside) {
        numTraps++;
        trappedThisBar = true;
        const dir = pending.dir === 'up' ? 'short' : 'long';
        const rMid = (pending.rangeHigh + pending.rangeLow) / 2;
        const aNow = Number.isFinite(atr14[i]) ? atr14[i] : atr14[i - 1];
        const buf = Number.isFinite(aNow) ? slBufferAtr * aNow : 0;
        const sl = dir === 'short' ? pending.extreme + buf : pending.extreme - buf;
        const tp1 = rMid;
        const tp2 = dir === 'short' ? pending.rangeLow : pending.rangeHigh;

        // Evaluate filters on trap signal bar (and volume on breakout bar)
        let pass = true;

        if (pass && ((dir === 'long' && !allowLongs) || (dir === 'short' && !allowShorts))) {
          skippedDir++;
          pass = false;
        }
        if (pass && useVolFilter && !pending.volOk) {
          skippedVol++;
          pass = false;
        }
        if (pass && skipWeekends) {
          const utcDay = (Math.floor(time[i] / 86400) + 4) % 7; // 0=Sun, 6=Sat
          if (utcDay === 0 || utcDay === 6) {
            skippedWeekend++;
            pass = false;
          }
        }
        if (pass && useSessionFilter) {
          const lkSec = ((time[i] + LK_OFFSET_SEC) % 86400 + 86400) % 86400;
          const lkMin = Math.floor(lkSec / 60);
          if (!inWindow(lkMin, lonStart, lonEnd) && !inWindow(lkMin, nyStart, nyEnd)) {
            skippedSession++;
            pass = false;
          }
        }
        if (pass && !allowFundingHours) {
          const mod8h = ((time[i] % EIGHT_HOURS_SEC) + EIGHT_HOURS_SEC) % EIGHT_HOURS_SEC;
          if (mod8h <= 3600 || mod8h >= EIGHT_HOURS_SEC - 3600) {
            skippedFunding++;
            pass = false;
          }
        }

        // Reward:Risk check to TP2
        const entryClose = close[i];
        const risk = dir === 'long' ? entryClose - sl : sl - entryClose;
        const reward = dir === 'long' ? tp2 - entryClose : entryClose - tp2;
        if (pass && (risk <= 0 || reward / risk < minRR)) {
          skippedRR++;
          pass = false;
        }

        // Isolated-margin liquidation price check
        const liq = dir === 'long'
          ? entryClose * (1 - 1 / leverage + 0.005)
          : entryClose * (1 + 1 / leverage - 0.005);
        if (pass && ((dir === 'long' && sl <= liq) || (dir === 'short' && sl >= liq))) {
          skippedLiq++;
          if (skippedLiq <= 10) {
            log(`Skipped ${dir.toUpperCase()} at bar ${i}: SL (${sl.toFixed(4)}) beyond liq (${liq.toFixed(4)})`);
          }
          pass = false;
        }

        // Only enter if flat or reversing
        if (pass && (!activeTrade || activeTrade.dir !== dir)) {
          signalDir[i] = dir;
          signalSl[i] = sl;
          slPlot[i] = sl;
          tp1Plot[i] = tp1;
          tp2Plot[i] = tp2;
          liqPlot[i] = liq;
          activeTrade = { dir, sl, tp1, tp2, liq, entryBar: i + 1 };

          if (dir === 'long') trapLongMark[i] = true;
          else trapShortMark[i] = true;
        }

        pending = null;
      }
    }
  }

  // 4. If not in a pending breakout, check if current bar breaks out of a valid range
  if (!pending && !trappedThisBar && validRange) {
    rangeHighPlot[i] = rHigh;
    rangeLowPlot[i] = rLow;

    const brokeUp = close[i] > rHigh;
    const brokeDown = close[i] < rLow;
    if (brokeUp || brokeDown) {
      numBreakouts++;
      const volOk = Number.isFinite(volSma20[i]) && volSma20[i] > 0 && volume[i] > volMult * volSma20[i];
      pending = {
        dir: brokeUp ? 'up' : 'down',
        rangeHigh: rHigh,
        rangeLow: rLow,
        bar: i,
        extreme: brokeUp ? high[i] : low[i],
        volOk,
      };
      if (brokeUp) breakoutUpMark[i] = true;
      else breakoutDownMark[i] = true;
    }
  }
}

// --- Strategy Execution ---
strategy.exit({ stopPrice: slPlot, limitPrice: tp2Plot });

strategy.onBar((i, s) => {
  if (s.position.side && s.position.barsInTrade >= maxBarsInTrade) {
    s.close(null, { comment: 'Time stop' });
    return;
  }
  const dir = signalDir[i];
  if (!dir) return;
  if (s.position.side === dir) return;

  const eq = s.equity;
  const entryClose = close[i];
  const stopDist = Math.abs(entryClose - signalSl[i]);
  if (!(eq > 0) || !(entryClose > 0) || !(stopDist > 0)) return;

  const riskAmt = eq * (riskPct / 100);
  const rawQty = riskAmt / stopDist;
  const maxQty = (eq * leverage) / entryClose;
  const qty = Math.min(rawQty, maxQty);
  if (!(qty > 0) || !Number.isFinite(qty)) return;

  if (dir === 'long') s.long('Trap L', { qty });
  else s.short('Trap S', { qty });
});

// --- Chart Plots & Markers ---
const pHigh = plot(rangeHighPlot, { title: 'Range High', color: '#4FA3F7', style: 'step', width: 1 });
const pLow = plot(rangeLowPlot, { title: 'Range Low', color: '#4FA3F7', style: 'step', width: 1 });
fill(pHigh, pLow, { color: 'rgba(79, 163, 247, 0.08)' });

plot(slPlot, { title: 'Locked SL', color: '#F6465D', style: 'dots', width: 2 });
plot(tp1Plot, { title: 'TP1 (Mid)', color: '#81C784', style: 'dots', width: 2 });
plot(tp2Plot, { title: 'TP2 (Target)', color: '#2EBD85', style: 'dots', width: 2 });
plot(liqPlot, { title: 'Liquidation', color: '#FF9800', style: 'dots', width: 2 });

marker(breakoutUpMark, { position: 'above', shape: 'circle', color: '#FF9800', text: 'B' });
marker(breakoutDownMark, { position: 'below', shape: 'circle', color: '#FF9800', text: 'B' });
marker(trapLongMark, { position: 'below', shape: 'up', color: '#2EBD85', text: 'TRAP L' });
marker(trapShortMark, { position: 'above', shape: 'down', color: '#F6465D', text: 'TRAP S' });

log(
  `Summary | ranges=${numRanges} breakouts=${numBreakouts} traps=${numTraps}`
  + ` | skipped: vol=${skippedVol} session=${skippedSession} funding=${skippedFunding}`
  + ` weekend=${skippedWeekend} dir=${skippedDir} rr=${skippedRR} liq=${skippedLiq}`
);
