// Unit tests for my-strategies/trap-setup.js through the real script worker.
import { readFileSync } from 'node:fs';

let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`  ok   ${name}`);
  else { failed++; console.log(`  FAIL ${name} ${detail}`); }
};

let reply = null;
globalThis.self = { postMessage: (m) => { reply = m; } };
await import('../public/js/script-worker.js');

const CODE = readFileSync(new URL('../my-strategies/trap-setup.js', import.meta.url), 'utf8');

function runScript(bars, inputs = {}, ctx = {}) {
  const packed = {
    time: Float64Array.from(bars.map((b) => b.time)),
    open: Float64Array.from(bars.map((b) => b.open)),
    high: Float64Array.from(bars.map((b) => b.high)),
    low: Float64Array.from(bars.map((b) => b.low)),
    close: Float64Array.from(bars.map((b) => b.close)),
    volume: Float64Array.from(bars.map((b) => b.volume)),
  };
  self.onmessage({ data: { id: 1, code: CODE, data: packed, inputs, ctx: { tfSec: 900, ...ctx } } });
  return reply;
}

function buildSyntheticBars() {
  const bars = [];
  let t = 1700006400; // 2023-11-15 00:00:00 UTC (Wed)
  const push = (open, high, low, close, volume = 1000) => {
    bars.push({ time: t, open, high, low, close, volume });
    t += 900;
  };
  const pushRange = (count, rLow, rHigh) => {
    const mid = (rLow + rHigh) / 2;
    for (let k = 0; k < count; k++) {
      if (k % 2 === 0) push(mid - 0.5, rHigh, mid - 0.8, mid + 0.5, 1000);
      else push(mid + 0.5, mid + 0.8, rLow, mid - 0.5, 1000);
    }
  };

  // 1. Fake breakout above [100, 106] -> SHORT, closed by time stop (16 bars)
  pushRange(25, 100, 106);
  push(105.5, 106.8, 105.2, 106.5, 2500); // bar 25: breakout above
  push(106.4, 106.6, 105.0, 105.2, 1200); // bar 26: trap back inside (signal)
  for (let k = 0; k < 20; k++) {
    // Stay between 101.5 and 105.8 so neither SL (~107) nor TP2 (100) is hit before time stop
    push(105.0, 105.8, 101.5, 103.5, 900);
  }

  // 2. Fake breakout below [100, 106] -> LONG, closed by TP2
  pushRange(25, 100, 106);
  push(100.5, 100.8, 99.2, 99.5, 2500); // breakout below
  push(99.6, 101.0, 99.4, 100.8, 1200); // trap back inside (signal)
  push(100.8, 102.0, 100.5, 101.8, 1000); // entry bar
  push(101.8, 103.8, 101.5, 103.5, 1000);
  push(103.5, 106.3, 103.2, 106.0, 1100); // hits TP2 = 106
  for (let k = 0; k < 5; k++) push(106.0, 106.2, 105.6, 105.9, 900);

  // 3. Real breakout above [104, 110] that keeps going -> NO TRADE
  pushRange(25, 104, 110);
  push(109.5, 110.8, 109.2, 110.5, 2500); // breakout above
  for (let k = 0; k < 8; k++) {
    const base = 110.6 + k * 0.6;
    push(base, base + 0.5, base - 0.1, base + 0.4, 1100);
  }

  return bars;
}

console.log('trap setup synthetic scenarios');
{
  const bars = buildSyntheticBars();
  const r = runScript(bars);
  check('runs without error', r.ok, r.error);
  const s = r.result?.strategy;
  check('has exactly 2 trades (1 short, 1 long; real breakout ignored)', s?.trades.length === 2, `got ${s?.trades.length}`);
  if (s?.trades.length === 2) {
    const [t1, t2] = s.trades;
    check('first trade is short from fake breakout above', t1.side === 'short' && t1.entryIndex === 27, `${t1.side} @ ${t1.entryIndex}`);
    check('first trade closed by time stop (16-17 bars)', t1.reason === 'Time stop' && t1.bars >= 16 && t1.bars <= 17, `${t1.reason} bars=${t1.bars}`);
    check('second trade is long from fake breakout below', t2.side === 'long', t2.side);
    check('second trade closed by Take profit', t2.reason === 'Take profit', t2.reason);
  }

  const slPlot = r.result.plots.find((p) => p.title === 'Locked SL')?.values;
  const tp2Plot = r.result.plots.find((p) => p.title === 'TP2 (Target)')?.values;
  check('SL and TP2 stay fixed during the first trade', slPlot && tp2Plot
    && Number.isFinite(slPlot[26]) && slPlot[27] === slPlot[26] && slPlot[35] === slPlot[26]
    && Number.isFinite(tp2Plot[26]) && tp2Plot[27] === tp2Plot[26] && tp2Plot[35] === tp2Plot[26]);
}

console.log('no look-ahead');
{
  const barsA = buildSyntheticBars();
  const barsB = buildSyntheticBars();
  // Mutate bars strictly after the first trap signal bar (bar 26)
  for (let k = 27; k < barsB.length; k++) {
    barsB[k] = { ...barsB[k], high: barsB[k].high + 50, low: barsB[k].low - 20, close: barsB[k].close + 30 };
  }
  const rA = runScript(barsA);
  const rB = runScript(barsB);
  const slA = rA.result.plots.find((p) => p.title === 'Locked SL')?.values;
  const slB = rB.result.plots.find((p) => p.title === 'Locked SL')?.values;
  const mA = rA.result.markers.filter((m) => m.i <= 26);
  const mB = rB.result.markers.filter((m) => m.i <= 26);
  check('signal bar SL and markers <= 26 are identical when future bars change',
    rA.ok && rB.ok && slA[26] === slB[26] && JSON.stringify(mA) === JSON.stringify(mB));
}

console.log('50,000 bars performance (< 3000ms)');
{
  const bars = [];
  let t = 1700006400;
  let p = 100;
  for (let i = 0; i < 50000; i++) {
    const o = p;
    const c = o + Math.sin(i / 5) * 0.8;
    bars.push({ time: t, open: o, high: Math.max(o, c) + 0.6, low: Math.min(o, c) - 0.6, close: c, volume: i % 15 === 0 ? 3000 : 1000 });
    p = c;
    t += 900;
  }
  const r = runScript(bars);
  check('50k bars runs ok and well under 3s', r.ok && r.ms < 1500, `ok=${r.ok} ms=${r.ms} err=${r.error}`);
}

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
if (failed) process.exit(1);
