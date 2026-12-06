import { sanitizeSingleLine } from '../sanitizer';

export const MAX_RATE_LIMIT_COOLDOWN_MS = 120000;

interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface GlobalModelLimiterOptions {
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  logger?: { log: (message: string) => void };
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function sleepWithAbort(
  ms: number,
  signal: AbortSignal | undefined,
  sleepFn: (ms: number) => Promise<void>
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError('Cooldown wait aborted.');
  }
  if (ms <= 0) {
    return;
  }
  if (!signal) {
    await sleepFn(ms);
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(createAbortError('Cooldown wait aborted.'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    void sleepFn(ms).then(
      () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface ModelConcurrencyLimiter {
  getMaxConcurrent(): number;
  getCooldownRemainingMs(): number | Promise<number>;
  notifyRateLimit(cooldownMs: number, source?: string): void | Promise<void>;
  runWithLimit<T>(
    fn: (leaseSignal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    onActiveObserved?: (activeCount: number) => void
  ): Promise<T>;
  getPeakObserved?(): number;
}

/**
 * Bounded process-wide semaphore ensuring total concurrent Groq model calls stay within
 * the configured global limit across all concurrent PR reviews and specialist agents,
 * with shared rate-limit cooldown coordination and peak concurrency telemetry.
 */
export class GlobalModelConcurrencyLimiter implements ModelConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly logger?: { log: (message: string) => void };
  private active = 0;
  private peakActive = 0;
  private cooldownUntilMs = 0;
  private readonly queue: Waiter[] = [];

  constructor(maxConcurrent = 2, options: GlobalModelLimiterOptions = {}) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.logger = options.logger;
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  getActiveCount(): number {
    return this.active;
  }

  getPeakActiveCount(): number {
    return this.peakActive;
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  getCooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntilMs - this.nowFn());
  }

  /**
   * Sets or extends a shared process-wide cooldown window after a 429 rate-limit response
   * so other concurrent workers pause instead of bursting into an exhausted quota window.
   */
  notifyRateLimit(cooldownMs: number, source?: string): void {
    const boundedMs = Math.max(0, Math.min(Math.round(cooldownMs), MAX_RATE_LIMIT_COOLDOWN_MS));
    if (boundedMs <= 0) {
      return;
    }
    const target = this.nowFn() + boundedMs;
    if (target > this.cooldownUntilMs) {
      this.cooldownUntilMs = target;
      this.logger?.log(
        `ModelLimiter cooldown activated: waitMs=${boundedMs}, active=${this.active}/${this.maxConcurrent}${source ? `, source=${sanitizeSingleLine(source, 40)}` : ''}`
      );
    }
  }

  private async waitForCooldown(signal?: AbortSignal): Promise<void> {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError('Model concurrency wait aborted during cooldown.');
      }
      const remaining = this.cooldownUntilMs - this.nowFn();
      if (remaining <= 0) {
        return;
      }
      await sleepWithAbort(remaining, signal, this.sleepFn);
    }
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('Model concurrency wait aborted before acquire.'));
    }

    if (this.active < this.maxConcurrent) {
      this.active++;
      if (this.active > this.peakActive) {
        this.peakActive = this.active;
      }
      return Promise.resolve(this.createReleaseFn());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            reject(createAbortError('Model concurrency wait aborted.'));
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.queue.push(waiter);
    });
  }

  async runWithLimit<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    onActiveObserved?: (activeCount: number) => void
  ): Promise<T> {
    while (true) {
      await this.waitForCooldown(signal);
      const release = await this.acquire(signal);
      if (this.getCooldownRemainingMs() > 0) {
        release();
        continue;
      }
      try {
        onActiveObserved?.(this.active);
        return await fn();
      } finally {
        release();
      }
    }
  }

  private createReleaseFn(): () => void {
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.pump();
    };
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.signal && next.onAbort) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.signal?.aborted) {
        next.reject(createAbortError('Model concurrency wait aborted.'));
        continue;
      }
      this.active++;
      if (this.active > this.peakActive) {
        this.peakActive = this.active;
      }
      next.resolve(this.createReleaseFn());
    }
  }
}

export function createGlobalModelLimiter(
  maxConcurrent = 2,
  options?: GlobalModelLimiterOptions
): GlobalModelConcurrencyLimiter {
  return new GlobalModelConcurrencyLimiter(maxConcurrent, options);
}
