interface Waiter {
  resolve: (release: () => void) => void;
  reject: (err: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Bounded process-wide semaphore ensuring total concurrent Groq model calls stay within
 * the configured global limit across all concurrent PR reviews and specialist agents.
 */
export class GlobalModelConcurrencyLimiter {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly queue: Waiter[] = [];

  constructor(maxConcurrent = 2) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  getActiveCount(): number {
    return this.active;
  }

  getQueuedCount(): number {
    return this.queue.length;
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError('Model concurrency wait aborted before acquire.'));
    }

    if (this.active < this.maxConcurrent) {
      this.active++;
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

  async runWithLimit<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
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
      next.resolve(this.createReleaseFn());
    }
  }
}

export function createGlobalModelLimiter(maxConcurrent = 2): GlobalModelConcurrencyLimiter {
  return new GlobalModelConcurrencyLimiter(maxConcurrent);
}
