// Local bridge between Wickline's Node.js server and the Kronos Python worker.
// Keeps one long-running Python process alive (lazy-started on first forecast)
// so NeoQuasar/Kronos-small is loaded once and reused across requests.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  KRONOS_LOOKBACK,
  KRONOS_MODEL_ID,
  KRONOS_MULTI_PATHS,
  KRONOS_TOKENIZER_ID,
  isSupportedForecastMarket,
  prepareForecastCandles,
  summarizeMultiPaths,
  validateForecastOutput,
} from '../public/js/kronos-candles.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PYTHON = process.env.KRONOS_PYTHON || 'C:\\Users\\Sivanujan_PC\\Desktop\\Kronos\\.venv\\Scripts\\python.exe';
const DEFAULT_KRONOS_DIR = process.env.KRONOS_DIR || 'C:\\Users\\Sivanujan_PC\\Desktop\\Kronos';
const DEFAULT_WORKER = path.join(HERE, 'kronos_worker.py');

export class KronosBridge {
  constructor({
    pythonPath = DEFAULT_PYTHON,
    kronosDir = DEFAULT_KRONOS_DIR,
    workerPath = DEFAULT_WORKER,
    runner = null, // optional custom async ({ candles, futureTimestamps, model, tokenizer }) => { predictions, device }
    maxCache = 50,
  } = {}) {
    this.pythonPath = pythonPath;
    this.kronosDir = kronosDir;
    this.workerPath = workerPath;
    this.runner = runner;
    this.maxCache = maxCache;

    this.proc = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject }
    this.queue = Promise.resolve();
    this.inflight = new Map(); // cacheKey -> Promise
    this.cache = new Map(); // cacheKey -> response object

    this.state = {
      stage: 'idle', // idle | starting | downloading | loading | predicting | ready | error
      message: '',
      modelLoaded: false,
      device: null,
      lastError: null,
      fix: null,
    };
  }

  status() {
    return { ...this.state };
  }

  _setStage(stage, message = '', extra = {}) {
    this.state = { ...this.state, stage, message, ...extra };
  }

  _ensureWorker() {
    if (this.proc && !this.proc.killed && this.proc.exitCode == null) {
      return Promise.resolve(this.proc);
    }

    if (!existsSync(this.pythonPath)) {
      const err = new Error(`Kronos Python not found: ${this.pythonPath}`);
      err.status = 503;
      err.fix = `Check the Kronos .venv path (${this.pythonPath}).`;
      this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
      return Promise.reject(err);
    }
    if (!existsSync(this.workerPath)) {
      const err = new Error(`Kronos worker file not found: ${this.workerPath}`);
      err.status = 503;
      err.fix = 'Verify lib/kronos_worker.py exists.';
      this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
      return Promise.reject(err);
    }

    this._setStage('starting', 'Starting Kronos Python worker...', { lastError: null, fix: null });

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

      proc.stderr.on('data', (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000);
      });

      rl.on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return; }

        if (msg.type === 'ready') {
          if (!settled) {
            settled = true;
            this._setStage('ready', 'Kronos Python worker ready');
            resolve(proc);
          }
          return;
        }
        if (msg.type === 'fatal') {
          const err = Object.assign(new Error(msg.error || 'Kronos worker failed'), { status: 503, fix: msg.fix || null });
          this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
          if (!settled) { settled = true; reject(err); }
          return;
        }
        if (msg.type === 'status') {
          this._setStage(msg.stage || 'loading', msg.message || '', {
            ...(msg.device ? { device: msg.device } : {}),
          });
          return;
        }
        if (msg.type === 'result' && msg.id != null) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            this._setStage('ready', 'Ready', {
              modelLoaded: true,
              device: msg.device || this.state.device,
              lastError: null,
              fix: null,
            });
            p.resolve(msg);
          }
          return;
        }
        if (msg.type === 'error' && msg.id != null) {
          const p = this.pending.get(msg.id);
          const err = Object.assign(new Error(msg.error || 'Kronos prediction failed'), {
            status: 502,
            fix: msg.fix || null,
          });
          this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
          if (p) {
            this.pending.delete(msg.id);
            p.reject(err);
          }
        }
      });

      proc.on('error', (e) => {
        const err = Object.assign(new Error(`Kronos Python process error: ${e.message}`), {
          status: 503,
          fix: `Check Python path: ${this.pythonPath}`,
        });
        this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
        if (!settled) { settled = true; reject(err); }
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        this.proc = null;
      });

      proc.on('exit', (code) => {
        rl.close();
        if (this.proc === proc) this.proc = null;
        const msg = stderrTail.trim()
          ? `Kronos Python worker stopped (code ${code}): ${stderrTail.trim().split('\n').slice(-2).join(' ')}`
          : `Kronos Python worker stopped unexpectedly (code ${code})`;
        const err = Object.assign(new Error(msg), {
          status: 503,
          fix: 'Restart the server or check Kronos .venv.',
        });
        if (!settled) {
          settled = true;
          this._setStage('error', err.message, { lastError: err.message, fix: err.fix });
          reject(err);
        }
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
      });
    });
  }

  _runPythonTask(payload) {
    const run = async () => {
      const proc = await this._ensureWorker();
      const id = this.nextId++;
      return new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
      });
    };
    const queued = this.queue.then(run, run);
    this.queue = queued.catch(() => {});
    return queued;
  }

  async forecast(body = {}, { nowSec = Math.floor(Date.now() / 1000) } = {}) {
    const market = isSupportedForecastMarket(body.symbol, body.tf);
    if (!market.ok) {
      throw Object.assign(new Error(market.message), { status: 400 });
    }

    const prepared = prepareForecastCandles(body.candles, {
      tf: market.tfId,
      tzOffset: 0,
      nowSec,
      required: KRONOS_LOOKBACK,
      sourceTfSec: body.sourceTfSec ? Number(body.sourceTfSec) : null,
    });
    if (!prepared.ok) {
      throw Object.assign(new Error(prepared.reason), {
        status: 400,
        have: prepared.have,
        required: prepared.required,
      });
    }

    const mode = body.mode === 'multi' ? 'multi' : 'single';
    const numPaths = mode === 'multi' ? KRONOS_MULTI_PATHS : 1;
    const lastClose = prepared.candles[prepared.candles.length - 1].close;
    const cacheKey = `${market.symbol}|${market.tfId}|${mode}|${numPaths}|${KRONOS_MODEL_ID}|${prepared.lastCompletedTime}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }

    if (this.inflight.has(cacheKey)) {
      return this.inflight.get(cacheKey);
    }

    const task = (async () => {
      const reqPayload = {
        candles: prepared.candles,
        futureTimestamps: prepared.futureTimestamps,
        model: KRONOS_MODEL_ID,
        tokenizer: KRONOS_TOKENIZER_ID,
        mode,
        numPaths,
      };
      const rawRes = this.runner
        ? await this.runner(reqPayload)
        : await this._runPythonTask(reqPayload);

      let result;
      if (mode === 'multi') {
        const summarized = summarizeMultiPaths(rawRes?.paths, {
          lastCompletedTime: prepared.lastCompletedTime,
          lastClose,
          tfSec: prepared.tfSec,
        });
        if (!summarized.ok) {
          throw Object.assign(new Error(`Invalid Kronos output: ${summarized.error}`), { status: 502 });
        }
        result = {
          symbol: market.symbol,
          tf: market.tfId,
          mode: 'multi',
          numPaths,
          lastCompletedTime: prepared.lastCompletedTime,
          lastClose,
          model: KRONOS_MODEL_ID,
          tokenizer: KRONOS_TOKENIZER_ID,
          device: rawRes.device || this.state.device || 'cpu',
          cached: false,
          bands: summarized.bands,
          summary: summarized.summary,
          paths: rawRes.paths,
        };
      } else {
        const valid = validateForecastOutput(rawRes?.predictions, {
          lastCompletedTime: prepared.lastCompletedTime,
          tfSec: prepared.tfSec,
        });
        if (!valid.ok) {
          throw Object.assign(new Error(`Invalid Kronos output: ${valid.error}`), { status: 502 });
        }
        result = {
          symbol: market.symbol,
          tf: market.tfId,
          mode: 'single',
          lastCompletedTime: prepared.lastCompletedTime,
          lastClose,
          model: KRONOS_MODEL_ID,
          tokenizer: KRONOS_TOKENIZER_ID,
          device: rawRes.device || this.state.device || 'cpu',
          cached: false,
          predictions: valid.predictions,
        };
      }

      if (this.cache.size >= this.maxCache) {
        const oldestKey = this.cache.keys().next().value;
        this.cache.delete(oldestKey);
      }
      this.cache.set(cacheKey, result);
      return result;
    })();

    this.inflight.set(cacheKey, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  shutdown() {
    if (this.proc && !this.proc.killed) {
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = null;
  }
}
