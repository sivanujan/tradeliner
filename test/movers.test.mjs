import assert from 'node:assert/strict';
import { rankMovers } from '../public/js/movers.js';

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ok ${name}`); };

const SAMPLE = [
  { full: 'BINANCEF:BTCUSDT', ticker: 'BTCUSDT.P', base: 'BTC', price: 95000, change: 4.2, volume: 2_500_000_000 },
  { full: 'BINANCEF:SOLUSDT', ticker: 'SOLUSDT.P', base: 'SOL', price: 185, change: 18.5, volume: 420_000_000 },
  { full: 'BINANCEF:PEPEUSDT', ticker: 'PEPEUSDT.P', base: 'PEPE', price: 0.000012, change: 32.1, volume: 800_000 },
  { full: 'BINANCEF:DOGEUSDT', ticker: 'DOGEUSDT.P', base: 'DOGE', price: 0.21, change: -12.4, volume: 190_000_000 },
  { full: 'BINANCEF:ADAUSDT', ticker: 'ADAUSDT.P', base: 'ADA', price: 0.65, change: -6.8, volume: 95_000_000 },
  { full: 'BINANCEF:XRPUSDT', ticker: 'XRPUSDT.P', base: 'XRP', price: 2.3, change: -22.0, volume: 500_000 },
];

ok('ranks most up (24h gainers) descending by change%', () => {
  const up = rankMovers(SAMPLE, { mode: 'up', minVol: 0 });
  assert.deepEqual(up.map((r) => r.base), ['PEPE', 'SOL', 'BTC', 'ADA', 'DOGE', 'XRP']);
});

ok('ranks most down (24h losers) ascending by change%', () => {
  const down = rankMovers(SAMPLE, { mode: 'down', minVol: 0 });
  assert.deepEqual(down.map((r) => r.base), ['XRP', 'DOGE', 'ADA', 'BTC', 'SOL', 'PEPE']);
});

ok('both mode splits positive gainers and negative losers', () => {
  const { up, down } = rankMovers(SAMPLE, { mode: 'both', minVol: 0, limit: 10 });
  assert.deepEqual(up.map((r) => r.base), ['PEPE', 'SOL', 'BTC']);
  assert.deepEqual(down.map((r) => r.base), ['XRP', 'DOGE', 'ADA']);
});

ok('minVol filters out low-volume coins', () => {
  const { up, down } = rankMovers(SAMPLE, { mode: 'both', minVol: 1_000_000 });
  assert.deepEqual(up.map((r) => r.base), ['SOL', 'BTC']);
  assert.deepEqual(down.map((r) => r.base), ['DOGE', 'ADA']);
});

ok('filter matches ticker or base case-insensitively', () => {
  const res = rankMovers(SAMPLE, { mode: 'up', filter: 'sol' });
  assert.deepEqual(res.map((r) => r.base), ['SOL']);
});

console.log(`movers: ${n} checks passed`);
