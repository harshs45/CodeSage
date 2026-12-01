export type DeliveryState = 'processing' | 'done';

interface CacheEntry {
  state: DeliveryState;
  expiresAt: number;
}

/**
 * Bounded in-memory TTL cache for `x-github-delivery` deduplication.
 * Stores only delivery state and expiration (no payloads).
 * Not durable across restarts/redeploys (Phase 1 limitation).
 */
export class DeliveryDedupeCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxSize: number;
  private readonly nowFn: () => number;

  constructor(options: { ttlMs: number; maxSize: number; nowFn?: () => number }) {
    this.ttlMs = options.ttlMs;
    this.maxSize = options.maxSize;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }

  /**
   * Attempts to claim a delivery ID in `processing` state.
   * Returns `false` if it is already `processing` or `done` within TTL.
   */
  tryAcquire(deliveryId: string): boolean {
    const now = this.nowFn();
    this.pruneExpired(now);

    if (this.entries.has(deliveryId)) {
      return false;
    }

    if (this.entries.size >= this.maxSize) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(deliveryId, {
      state: 'processing',
      expiresAt: now + this.ttlMs,
    });
    return true;
  }

  markDone(deliveryId: string): void {
    const now = this.nowFn();
    this.entries.delete(deliveryId);
    if (this.entries.size >= this.maxSize) {
      this.pruneExpired(now);
      if (this.entries.size >= this.maxSize) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey !== undefined) {
          this.entries.delete(oldestKey);
        }
      }
    }
    this.entries.set(deliveryId, {
      state: 'done',
      expiresAt: now + this.ttlMs,
    });
  }

  /**
   * Removes a failed delivery so GitHub's redelivery (which reuses the same delivery ID) can retry.
   */
  releaseFailed(deliveryId: string): void {
    this.entries.delete(deliveryId);
  }

  getState(deliveryId: string): DeliveryState | undefined {
    const now = this.nowFn();
    const entry = this.entries.get(deliveryId);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= now) {
      this.entries.delete(deliveryId);
      return undefined;
    }
    return entry.state;
  }

  size(): number {
    this.pruneExpired(this.nowFn());
    return this.entries.size;
  }
}
