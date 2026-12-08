// Shared Binance Futures REST rate limiter & circuit breaker.
// - At most `maxInFlight` (default 2) concurrent requests.
// - Supports 'high' priority (Pump Scanner) ahead of 'normal' priority (Research Data Store).
// - Reads X-MBX-USED-WEIGHT-1M and pauses until the next UTC minute when usage > `weightLimit` (800).
// - On HTTP 418 or 429, parses Retry-After or Binance ban timestamp and halts normal-priority work until then.

export class BinanceRateLimitError extends Error {
  constructor(message, status, banUntil) {
    super(message);
    this.name = 'BinanceRateLimitError';
    this.status = status;
    this.banUntil = banUntil;
  }
}

export function parseBanUntil(res, bodyText = '', nowMs = Date.now()) {
  const status = res?.status || 429;
  const retryAfter = res?.headers?.get?.('retry-after');
  if (retryAfter != null && retryAfter !== '') {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return nowMs + secs * 1000;
    const dt = Date.parse(retryAfter);
    if (Number.isFinite(dt)) return dt;
  }
  // Binance 418/429 body often says: "... IP banned until 1700000123456"
  const m = /banned\s+until\s+(\d{10,13})/i.exec(String(bodyText));
  if (m) {
    const raw = Number(m[1]);
    if (Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  }
  return nowMs + (status === 418 ? 15 * 60_000 : 60_000);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class BinanceLimiter {
  constructor({ maxInFlight = 2, weightLimit = 800, fetchFn = null, nowFn = () => Date.now(), sleepFn = sleep } = {}) {
    this.maxInFlight = maxInFlight;
    this.weightLimit = weightLimit;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.sleepFn = sleepFn;
    this.inFlight = 0;
    this.highQueue = [];
    this.normalQueue = [];
    this.usedWeight = 0;
    this.weightPausedUntil = 0;
    this.banUntil = 0;
    this.draining = false;
  }

  status() {
    return {
      usedWeight: this.usedWeight,
      weightLimit: this.weightLimit,
      weightPausedUntil: this.weightPausedUntil,
      banUntil: this.banUntil,
      inFlight: this.inFlight,
      queued: this.highQueue.length + this.normalQueue.length,
    };
  }

  isBanned() {
    return this.nowFn() < this.banUntil;
  }

  enqueue(fn, { priority = 'normal' } = {}) {
    return new Promise((resolve, reject) => {
      const item = { fn, resolve, reject, priority };
      if (priority === 'high') this.highQueue.push(item);
      else this.normalQueue.push(item);
      this.pump();
    });
  }

  async pump() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.inFlight < this.maxInFlight && (this.highQueue.length || this.normalQueue.length)) {
        const now = this.nowFn();
        if (now < this.banUntil) {
          // Reject any queued normal-priority requests immediately when banned
          while (this.normalQueue.length) {
            const job = this.normalQueue.shift();
            job.reject(new BinanceRateLimitError(`Binance rate limit/ban active until ${new Date(this.banUntil).toISOString()}`, 418, this.banUntil));
          }
          if (!this.highQueue.length) break;
        }
        if (now < this.weightPausedUntil) {
          const waitMs = Math.max(0, this.weightPausedUntil - now);
          if (waitMs > 0) await this.sleepFn(waitMs);
        }
        const job = this.highQueue.shift() || this.normalQueue.shift();
        if (!job) break;
        this.inFlight++;
        Promise.resolve()
          .then(() => job.fn())
          .then(job.resolve, job.reject)
          .finally(() => {
            this.inFlight--;
            this.pump();
          });
      }
    } finally {
      this.draining = false;
    }
  }

  async fetchJson(url, { priority = 'normal', timeoutMs = 15000, fetchFn = null } = {}) {
    const doFetch = fetchFn || this.fetchFn || globalThis.fetch;
    return this.enqueue(async () => {
      const now = this.nowFn();
      if (priority !== 'high' && now < this.banUntil) {
        throw new BinanceRateLimitError(`Binance rate limit/ban active until ${new Date(this.banUntil).toISOString()}`, 418, this.banUntil);
      }
      const res = await doFetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });

      const weightHdr = res.headers?.get?.('x-mbx-used-weight-1m');
      if (weightHdr != null) {
        const w = Number(weightHdr);
        if (Number.isFinite(w)) {
          this.usedWeight = w;
          if (w > this.weightLimit) {
            const t = this.nowFn();
            this.weightPausedUntil = Math.floor(t / 60_000) * 60_000 + 60_000;
          }
        }
      }

      if (res.status === 418 || res.status === 429) {
        const text = await res.text().catch(() => '');
        const until = parseBanUntil(res, text, this.nowFn());
        this.banUntil = Math.max(this.banUntil, until);
        throw new BinanceRateLimitError(`Binance HTTP ${res.status}${text ? `: ${text.slice(0, 160)}` : ''}`, res.status, this.banUntil);
      }

      if (!res.ok) {
        const err = new Error(`Binance HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }

      return res.json();
    }, { priority });
  }
}

export const binanceLimiter = new BinanceLimiter();
