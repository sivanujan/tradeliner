#!/usr/bin/env node
// Exports stored Binance Futures 1h data (data/research/klines-1h/) to Kronos finetune_csv format
// with a strict chronological split: train <= dateA, val (dateA..dateB], test > dateB.
// Test data (> dateB) is NEVER written to train/val files.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from '../../lib/research-store.mjs';
import { aggregate1hToTf } from '../../lib/kronos-lab-data.mjs';
import { SUPPORTED_TFS, canonicalTfId } from '../../public/js/kronos-candles.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(HERE));

function parseArgs(argv) {
  const args = {
    symbols: 'BTCUSDT,ETHUSDT,SOLUSDT',
    tf: '1h',
    dateA: '',
    dateB: '',
    outDir: path.join(ROOT, 'data', 'research', 'kronos-finetune', 'export_default'),
    expName: 'crypto_perp_finetune',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length) {
      args[k.slice(2)] = argv[++i];
    }
  }
  return args;
}

function fmtKronosTimestamp(sec) {
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:00`;
}

function toKronosCsv(rows) {
  const lines = ['timestamps,open,high,low,close,volume,amount'];
  for (const r of rows) {
    const amt = r.quoteVolume ?? (r.volume * r.close);
    lines.push(`${fmtKronosTimestamp(r.time)},${r.open},${r.high},${r.low},${r.close},${r.volume},${amt}`);
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const tfId = canonicalTfId(args.tf) || '1h';
  if (!['1h', '4h', '1D'].includes(tfId)) {
    throw new Error('Export script supports stored 1h, 4h, or 1D from data/research/klines-1h.');
  }
  const tfSec = SUPPORTED_TFS[tfId];
  if (!args.dateA || !args.dateB) {
    throw new Error('Specify --dateA YYYY-MM-DD --dateB YYYY-MM-DD for strict train/val/test split.');
  }
  const cutA = Math.floor(new Date(`${args.dateA}T23:59:59Z`).getTime() / 1000);
  const cutB = Math.floor(new Date(`${args.dateB}T23:59:59Z`).getTime() / 1000);
  if (!(cutA < cutB)) throw new Error('dateA must be strictly before dateB');

  const symbols = args.symbols.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  const klinesDir = path.join(ROOT, 'data', 'research', 'klines-1h');
  const cols = ['openTime', 'open', 'high', 'low', 'close', 'baseVolume', 'quoteVolume', 'trades', 'takerBuyBase', 'takerBuyQuote'];

  const trainRows = [];
  const valRows = [];
  const testRows = [];

  for (const sym of symbols) {
    const file = path.join(klinesDir, `${sym}.csv`);
    let text;
    try { text = await fs.readFile(file, 'utf8'); } catch { continue; }
    const parsed = parseCsv(text, cols, 'openTime').map((r) => ({
      time: Math.floor(r.openTime / 1000),
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.baseVolume,
      quoteVolume: r.quoteVolume,
    }));
    const bars = aggregate1hToTf(parsed, tfSec);
    for (const b of bars) {
      if (b.time <= cutA) trainRows.push(b);
      else if (b.time <= cutB) valRows.push(b);
      else testRows.push(b);
    }
  }

  await fs.mkdir(args.outDir, { recursive: true });
  await fs.writeFile(path.join(args.outDir, 'train.csv'), toKronosCsv(trainRows), 'utf8');
  await fs.writeFile(path.join(args.outDir, 'val.csv'), toKronosCsv(valRows), 'utf8');
  await fs.writeFile(path.join(args.outDir, 'train_val.csv'), toKronosCsv([...trainRows, ...valRows]), 'utf8');
  await fs.writeFile(path.join(args.outDir, 'test.csv'), toKronosCsv(testRows), 'utf8');

  const totalTrainVal = trainRows.length + valRows.length || 1;
  const trainRatio = Number((trainRows.length / totalTrainVal).toFixed(4));
  const valRatio = Number((1 - trainRatio).toFixed(4));

  await fs.writeFile(path.join(args.outDir, 'split.json'), JSON.stringify({
    symbols,
    tf: tfId,
    dateA: args.dateA,
    dateB: args.dateB,
    testAfter: args.dateB,
    counts: { train: trainRows.length, val: valRows.length, test: testRows.length },
  }, null, 2), 'utf8');

  const yaml = `data:
  data_path: "./data/train_val.csv"
  lookback_window: 400
  predict_window: 6
  max_context: 512
  clip: 5.0
  train_ratio: ${trainRatio}
  val_ratio: ${valRatio}
  test_ratio: 0.0

training:
  tokenizer_epochs: 15
  basemodel_epochs: 10
  batch_size: 32
  log_interval: 50
  num_workers: 2
  seed: 42
  tokenizer_learning_rate: 0.0002
  predictor_learning_rate: 0.000001
  adam_beta1: 0.9
  adam_beta2: 0.95
  adam_weight_decay: 0.1
  accumulation_steps: 1

model_paths:
  pretrained_tokenizer: "NeoQuasar/Kronos-Tokenizer-base"
  pretrained_predictor: "NeoQuasar/Kronos-small"
  exp_name: "${args.expName}"
  base_path: "./finetuned/"
  base_save_path: ""
  finetuned_tokenizer: ""
  tokenizer_save_name: "tokenizer"
  basemodel_save_name: "basemodel"

experiment:
  name: "${args.expName}"
  description: "Wickline crypto perpetual fine-tune"
  use_comet: false
  train_tokenizer: true
  train_basemodel: true
  skip_existing: false

device:
  use_cuda: true
  device_id: 0
`;
  await fs.writeFile(path.join(args.outDir, 'config.yaml'), yaml, 'utf8');
  console.log(`Exported to ${args.outDir}: train=${trainRows.length}, val=${valRows.length}, test=${testRows.length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
