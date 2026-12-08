// Isolated Kronos Lab bridge for model options (mini/small/base/checkpoints)
// and batch walk-forward forecasting. Uses its own Python worker process so it
// never blocks the live chart's /api/forecast endpoint.

import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  dedupeAndSortUtcBars,
  summarizeMultiPaths,
  validateForecastOutput,
} from '../public/js/kronos-candles.js';
import { LAB_TFS, canonicalLabTf } from './kronos-lab-data.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const DEFAULT_PYTHON = process.env.KRONOS_PYTHON || 'C:\\Users\\Sivanujan_PC\\Desktop\\Kronos\\.venv\\Scripts\\python.exe';
const DEFAULT_KRONOS_DIR = process.env.KRONOS_DIR || 'C:\\Users\\Sivanujan_PC\\Desktop\\Kronos';
const DEFAULT_WORKER = path.join(HERE, 'kronos_worker.py');

export const LAB_MODELS = {
  'Kronos-mini': {
    label: 'Kronos-mini (2k ctx)',
    model: 'NeoQuasar/Kronos-mini',
    tokenizer: 'NeoQuasar/Kronos-Tokenizer-2k',
    maxContext: 2048,
  },
  'Kronos-small': {
    label: 'Kronos-small (512 ctx)',
    model: 'NeoQuasar/Kronos-small',
    tokenizer: 'NeoQuasar/Kronos-Tokenizer-base',
    maxContext: 512,
  },
  'Kronos-base': {
    label: 'Kronos-base (512 ctx)',
    model: 'NeoQuasar/Kronos-base',
    tokenizer: 'NeoQuasar/Kronos-Tokenizer-base',
    maxContext: 512,
  },
};

export async function listCheckpoints(extraDirs = []) {
  const roots = [
    path.join(ROOT, 'data', 'research', 'kronos-finetune'),
    path.join(DEFAULT_KRONOS_DIR, 'finetune_csv', 'finetuned'),
    ...extraDirs,
  ];
  const out = [];
  for (const r of roots) {
    let entries;
    try { entries = await fs.readdir(r, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const expDir = path.join(r, e.name);
      const tokDir = path.join(expDir, 'tokenizer', 'best_model');
      const modDir = path.join(expDir, 'basemodel', 'best_model');
      if (!existsSync(tokDir) || !existsSync(modDir)) continue;
      let meta = null;
      try { meta = JSON.parse(await fs.readFile(path.join(expDir, 'split.json'), 'utf8')); } catch { /* optional */ }
      out.push({
        id: `checkpoint:${expDir}`,
        name: e.name,
        modelPath: modDir,
        tokenizerPath: tokDir,
        testAfter: meta?.testAfter || null,
      });
    }
  }
  return out;
}

export function resolveModelSpec(modelKey = 'Kronos-small') {
  if (typeof modelKey === 'string' && modelKey.startsWith('checkpoint:')) {
    const expDir = modelKey.slice('checkpoint:'.length);
    const tokDir = path.join(expDir, 'tokenizer', 'best_model');
    const modDir = path.join(expDir, 'basemodel', 'best_model');
    if (!existsSync(tokDir) || !existsSync(modDir)) {
      throw Object.assign(new Error(`Checkpoint not found: ${expDir}`), { status: 400 });
    }
    return {
      key: modelKey,
      model: modDir,
      tokenizer: tokDir,
      maxContext: 512,
      isCheckpoint: true,
    };
  }
  const preset = LAB_MODELS[modelKey] || LAB_MODELS['Kronos-small'];
  return {
    key: Object.hasOwn(LAB_MODELS, modelKey) ? modelKey : 'Kronos-small',
    ...preset,
    isCheckpoint: false,
  };
}

export class KronosLabBridge {
  constructor({
    pythonPath = DEFAULT_PYTHON,
    kronosDir = DEFAULT_KRONOS_DIR,
    workerPath = DEFAULT_WORKER,
    runner = null,
  } = {}) {
    this.pythonPath = pythonPath;
    this.kronosDir = kronosDir;
    this.workerPath = workerPath;
    this.runner = runner;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.queue = Promise.resolve();
  }

  _ensureWorker() {
    if (this.proc && !this.proc.killed && this.proc.exitCode == null) {
      return Promise.resolve(this.proc);
    }
    if (!existsSync(this.pythonPath)) {
      return Promise.reject(Object.assign(new Error(`Kronos Python not found: ${this.pythonPath}`), { status: 503 }));
    }
    return new Promise((resolve, reject) => {
      const proc = spawn(this.pythonPath, ['-u', this.workerPath], {
        cwd: this.kronosDir,
        env: {
          ...process.env,
          KRONOS_DIR: this.kronosDir,
          PYTHONUNBUFFERED: '1',
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = proc;
      let settled = false;
      const rl = readline.createInterface({ input: proc.stdout });
      let stderrTail = '';
      proc.stderr.on('data', (c) => { stderrTail = (stderrTail + c.toString('utf8')).slice(-3000); });
      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.type === 'ready' && !settled) { settled = true; resolve(proc); return; }
        if (msg.type === 'fatal') {
          const err = Object.assign(new Error(msg.error || 'Worker fatal'), { status: 503 });
          if (!settled) { settled = true; reject(err); }
          return;
        }
        if ((msg.type === 'result' || msg.type === 'error') && msg.id != null) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.type === 'error') p.reject(Object.assign(new Error(msg.error || 'Batch failed'), { status: 502 }));
          else p.resolve(msg);
        }
      });
      proc.on('exit', (code) => {
        rl.close();
        if (this.proc === proc) this.proc = null;
        const err = Object.assign(new Error(`Lab worker exited (${code}): ${stderrTail.trim().split('\n').slice(-2).join(' ')}`), { status: 503 });
        if (!settled) { settled = true; reject(err); }
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      });
    });
  }

  _runBatchTask(payload) {
    const run = async () => {
      const proc = await this._ensureWorker();
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ type: 'batch', id, ...payload }) + '\n');
      });
    };
    const q = this.queue.then(run, run);
    this.queue = q.catch(() => {});
    return q;
  }

  async forecastBatch(body = {}) {
    const spec = resolveModelSpec(body.model || 'Kronos-small');
    const horizon = Math.min(48, Math.max(1, Math.round(Number(body.horizon) || 6)));
    const paths = Math.min(50, Math.max(1, Math.round(Number(body.paths) || 1)));
    const T = Number.isFinite(Number(body.T)) ? Number(body.T) : 1.0;
    const topP = Number.isFinite(Number(body.topP)) ? Number(body.topP) : 0.9;
    const sampleCount = Math.max(1, Math.round(Number(body.sampleCount) || 1));

    const rawWindows = Array.isArray(body.windows) ? body.windows : [];
    if (!rawWindows.length) {
      throw Object.assign(new Error('windows array is required'), { status: 400 });
    }

    const preparedWindows = [];
    for (let i = 0; i < rawWindows.length; i++) {
      const w = rawWindows[i];
      const tfId = canonicalLabTf(w?.tf);
      if (!tfId) throw Object.assign(new Error(`Unsupported timeframe at window ${i}: ${w?.tf}`), { status: 400 });
      const tfSec = LAB_TFS[tfId];
      const candles = dedupeAndSortUtcBars(w?.candles, 0);
      if (candles.length < 10 || candles.length > spec.maxContext) {
        throw Object.assign(
          new Error(`Window ${i} candle count ${candles.length} outside [10, ${spec.maxContext}] for ${spec.key}`),
          { status: 400 }
        );
      }
      const lastTime = candles[candles.length - 1].time;
      const futureTimestamps = Array.from({ length: horizon }, (_, k) => lastTime + (k + 1) * tfSec);
      preparedWindows.push({
        symbol: String(w.symbol || ''),
        tf: tfId,
        tfSec,
        lastTime,
        lastClose: candles[candles.length - 1].close,
        candles,
        futureTimestamps,
      });
    }

    const reqPayload = {
      model: spec.model,
      tokenizer: spec.tokenizer,
      maxContext: spec.maxContext,
      paths,
      T,
      topP,
      sampleCount,
      windows: preparedWindows.map((w) => ({
        symbol: w.symbol,
        tf: w.tf,
        candles: w.candles,
        futureTimestamps: w.futureTimestamps,
      })),
    };

    const rawRes = this.runner
      ? await this.runner(reqPayload)
      : await this._runBatchTask(reqPayload);

    const out = [];
    const results = rawRes?.results || [];
    for (let i = 0; i < preparedWindows.length; i++) {
      const w = preparedWindows[i];
      const r = results[i] || {};
      if (paths > 1) {
        const sum = summarizeMultiPaths(r.paths, {
          lastCompletedTime: w.lastTime,
          lastClose: w.lastClose,
          tfSec: w.tfSec,
          horizon,
        });
        if (!sum.ok) throw Object.assign(new Error(`Invalid batch multi-path output at ${i}: ${sum.error}`), { status: 502 });
        out.push({
          symbol: w.symbol,
          tf: w.tf,
          lastTime: w.lastTime,
          lastClose: w.lastClose,
          bands: sum.bands,
          summary: sum.summary,
          paths: r.paths,
        });
      } else {
        const v = validateForecastOutput(r.predictions, {
          lastCompletedTime: w.lastTime,
          tfSec: w.tfSec,
          horizon,
        });
        if (!v.ok) throw Object.assign(new Error(`Invalid batch output at ${i}: ${v.error}`), { status: 502 });
        out.push({
          symbol: w.symbol,
          tf: w.tf,
          lastTime: w.lastTime,
          lastClose: w.lastClose,
          predictions: v.predictions,
        });
      }
    }

    return {
      model: spec.key,
      modelId: spec.model,
      tokenizerId: spec.tokenizer,
      maxContext: spec.maxContext,
      device: rawRes?.device || 'cpu',
      loadTimeMs: rawRes?.loadTimeMs ?? 0,
      horizon,
      paths,
      results: out,
    };
  }

  shutdown() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = null;
  }
}
