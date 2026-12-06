import crypto from 'node:crypto';
import Redis from 'ioredis';
import { RedisQueueConfig } from '../config';
import { buildQueueKeyNamespace } from '../queue/supersedeRegistry';
import { MAX_RATE_LIMIT_COOLDOWN_MS, ModelConcurrencyLimiter } from '../reviewer/concurrencyLimiter';
import { sanitizeSingleLine } from '../sanitizer';

export const DEFAULT_SEMAPHORE_LEASE_TTL_MS = 90_000;
export const DEFAULT_SEMAPHORE_POLL_MIN_MS = 35;
export const DEFAULT_SEMAPHORE_POLL_MAX_MS = 120;

export interface RedisModelLimiterOptions {
  leaseTtlMs?: number;
  renewIntervalMs?: number;
  autoRenew?: boolean;
  pollIntervalMs?: number;
  pollJitterMs?: number;
  maxCooldownMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  logger?: { log: (message: string) => void; error?: (message: string) => void };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    throw createAbortError('Semaphore wait aborted.');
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
      reject(createAbortError('Semaphore wait aborted.'));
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

const ACQUIRE_SLOT_LUA = `
local slotsKey = KEYS[1]
local fenceKey = KEYS[2]
local cooldownKey = KEYS[3]
local ownerToken = ARGV[1]
local maxConcurrent = tonumber(ARGV[2])
local leaseTtlMs = tonumber(ARGV[3])

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)

local cooldownUntilRaw = redis.call('GET', cooldownKey)
if cooldownUntilRaw then
  local cooldownUntil = tonumber(cooldownUntilRaw) or 0
  if cooldownUntil > nowMs then
    return { 0, 0, 0, string.format('%.0f', cooldownUntil - nowMs) }
  end
end

local existing = redis.call('HGETALL', slotsKey)
local liveCount = 0
for i = 1, #existing, 2 do
  local tok = existing[i]
  local exp = tonumber(existing[i + 1]) or 0
  if exp <= nowMs then
    redis.call('HDEL', slotsKey, tok)
  else
    liveCount = liveCount + 1
  end
end

if liveCount >= maxConcurrent then
  return { 0, liveCount, 0, '0' }
end

local newExp = nowMs + leaseTtlMs
redis.call('HSET', slotsKey, ownerToken, string.format('%.0f', newExp))
local safetyExpireSec = math.max(5, math.ceil((leaseTtlMs * 3) / 1000))
redis.call('EXPIRE', slotsKey, safetyExpireSec)
local fence = redis.call('INCR', fenceKey)
redis.call('EXPIRE', fenceKey, 86400)

return { 1, liveCount + 1, fence, '0' }
`;

const RENEW_SLOT_LUA = `
local slotsKey = KEYS[1]
local ownerToken = ARGV[1]
local leaseTtlMs = tonumber(ARGV[2])

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)

local expRaw = redis.call('HGET', slotsKey, ownerToken)
if not expRaw then
  return 0
end
local exp = tonumber(expRaw) or 0
if exp <= nowMs then
  redis.call('HDEL', slotsKey, ownerToken)
  return 0
end

local newExp = nowMs + leaseTtlMs
redis.call('HSET', slotsKey, ownerToken, string.format('%.0f', newExp))
local safetyExpireSec = math.max(5, math.ceil((leaseTtlMs * 3) / 1000))
redis.call('EXPIRE', slotsKey, safetyExpireSec)
return 1
`;

const RELEASE_SLOT_LUA = `
local slotsKey = KEYS[1]
local ownerToken = ARGV[1]
return redis.call('HDEL', slotsKey, ownerToken)
`;

const SET_COOLDOWN_LUA = `
local cooldownKey = KEYS[1]
local durationMs = tonumber(ARGV[1])

if durationMs <= 0 then
  return { 0, '0' }
end

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local candidateUntil = nowMs + durationMs

local currentRaw = redis.call('GET', cooldownKey)
local currentUntil = currentRaw and tonumber(currentRaw) or 0
if candidateUntil <= currentUntil then
  return { 0, string.format('%.0f', currentUntil - nowMs) }
end

redis.call('SET', cooldownKey, string.format('%.0f', candidateUntil), 'PX', math.max(1000, math.ceil(durationMs + 1000)))
return { 1, string.format('%.0f', candidateUntil - nowMs) }
`;

const GET_COOLDOWN_LUA = `
local cooldownKey = KEYS[1]
local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local currentRaw = redis.call('GET', cooldownKey)
if not currentRaw then
  return '0'
end
local currentUntil = tonumber(currentRaw) or 0
if currentUntil <= nowMs then
  return '0'
end
return string.format('%.0f', currentUntil - nowMs)
`;

const GET_LIVE_COUNT_LUA = `
local slotsKey = KEYS[1]
local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local existing = redis.call('HGETALL', slotsKey)
local liveCount = 0
for i = 1, #existing, 2 do
  local tok = existing[i]
  local exp = tonumber(existing[i + 1]) or 0
  if exp <= nowMs then
    redis.call('HDEL', slotsKey, tok)
  else
    liveCount = liveCount + 1
  end
end
return liveCount
`;

export interface AcquiredSemaphorePermit {
  ownerToken: string;
  activeCount: number;
  fence: number;
  leaseSignal: AbortSignal;
  renew: () => Promise<boolean>;
  release: () => Promise<boolean>;
}

/**
 * Atomic Redis-backed distributed semaphore capping simultaneous Groq model calls
 * across all worker processes, timed by Redis TIME with active lease renewal,
 * automatic lease expiry on worker sleep/crash, owner-checked release, fencing,
 * and AbortController cancellation if a lease is lost mid-flight.
 */
export class RedisModelConcurrencyLimiter implements ModelConcurrencyLimiter {
  private readonly redis: Redis;
  private readonly maxConcurrent: number;
  private readonly slotsKey: string;
  private readonly fenceKey: string;
  private readonly cooldownKey: string;
  private readonly leaseTtlMs: number;
  private readonly renewIntervalMs: number;
  private readonly autoRenew: boolean;
  private readonly pollIntervalMs: number;
  private readonly pollJitterMs: number;
  private readonly maxCooldownMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly logger?: { log: (message: string) => void; error?: (message: string) => void };
  private peakObserved = 0;
  private readonly activePermits = new Map<string, AcquiredSemaphorePermit>();

  constructor(
    redis: Redis,
    config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
    maxConcurrent = 2,
    options: RedisModelLimiterOptions = {}
  ) {
    this.redis = redis;
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    const ns = buildQueueKeyNamespace(config);
    this.slotsKey = `${ns}:semaphore:slots`;
    this.fenceKey = `${ns}:semaphore:fence`;
    this.cooldownKey = `${ns}:groq:cooldown_until`;

    this.leaseTtlMs = Math.max(50, Math.floor(options.leaseTtlMs ?? DEFAULT_SEMAPHORE_LEASE_TTL_MS));
    this.renewIntervalMs = Math.max(
      15,
      Math.floor(options.renewIntervalMs ?? Math.max(25, Math.floor(this.leaseTtlMs / 3)))
    );
    this.autoRenew = options.autoRenew ?? true;
    this.pollIntervalMs = Math.max(10, Math.floor(options.pollIntervalMs ?? DEFAULT_SEMAPHORE_POLL_MIN_MS));
    this.pollJitterMs = Math.max(0, Math.floor(options.pollJitterMs ?? DEFAULT_SEMAPHORE_POLL_MAX_MS));
    this.maxCooldownMs = Math.max(
      1000,
      Math.floor(options.maxCooldownMs ?? MAX_RATE_LIMIT_COOLDOWN_MS)
    );
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.randomFn = options.randomFn ?? Math.random;
    this.logger = options.logger;
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  getPeakObserved(): number {
    return this.peakObserved;
  }

  async getLiveActiveCount(): Promise<number> {
    const raw = await this.redis.eval(GET_LIVE_COUNT_LUA, 1, this.slotsKey);
    return Number(raw) || 0;
  }

  async getCooldownRemainingMs(): Promise<number> {
    const raw = await this.redis.eval(GET_COOLDOWN_LUA, 1, this.cooldownKey);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  async notifyRateLimit(cooldownMs: number, source?: string): Promise<void> {
    if (!Number.isFinite(cooldownMs) || cooldownMs <= 0) {
      return;
    }
    const bounded = Math.min(this.maxCooldownMs, Math.max(0, Math.floor(cooldownMs)));
    const raw = (await this.redis.eval(
      SET_COOLDOWN_LUA,
      1,
      this.cooldownKey,
      String(bounded)
    )) as [number, string];

    const extended = Number(raw?.[0]) === 1;
    const remainingMs = Number(raw?.[1] ?? '0');
    if (extended) {
      this.logger?.log(
        `Shared Redis rate-limit cooldown activated: cooldownMs=${remainingMs}${source ? ` source=${sanitizeSingleLine(source, 40)}` : ''}`
      );
    }
  }

  async acquire(signal?: AbortSignal): Promise<AcquiredSemaphorePermit> {
    for (;;) {
      if (signal?.aborted) {
        throw createAbortError('Semaphore acquire aborted.');
      }

      const ownerToken = `sem_${crypto.randomUUID()}`;
      const res = (await this.redis.eval(
        ACQUIRE_SLOT_LUA,
        3,
        this.slotsKey,
        this.fenceKey,
        this.cooldownKey,
        ownerToken,
        String(this.maxConcurrent),
        String(this.leaseTtlMs)
      )) as [number, number, number, string];

      const acquired = Number(res[0]) === 1;
      const activeCount = Number(res[1]) || 0;
      const fence = Number(res[2]) || 0;
      const cooldownWaitMs = Number(res[3] ?? '0') || 0;

      if (acquired) {
        if (activeCount > this.peakObserved) {
          this.peakObserved = activeCount;
        }
        return this.createPermit(ownerToken, activeCount, fence);
      }

      const jitter = Math.floor(this.randomFn() * Math.max(1, this.pollJitterMs));
      const waitMs = cooldownWaitMs > 0 ? cooldownWaitMs + jitter : this.pollIntervalMs + jitter;
      await sleepWithAbort(waitMs, signal, this.sleepFn);
    }
  }

  private createPermit(
    ownerToken: string,
    activeCount: number,
    fence: number
  ): AcquiredSemaphorePermit {
    const leaseController = new AbortController();
    let released = false;
    let renewTimer: NodeJS.Timeout | undefined;

    const stopRenewTimer = () => {
      if (renewTimer) {
        clearInterval(renewTimer);
        renewTimer = undefined;
      }
    };

    const renew = async (): Promise<boolean> => {
      if (released) {
        return false;
      }
      try {
        const res = await this.redis.eval(
          RENEW_SLOT_LUA,
          1,
          this.slotsKey,
          ownerToken,
          String(this.leaseTtlMs)
        );
        if (Number(res) !== 1) {
          stopRenewTimer();
          if (!leaseController.signal.aborted) {
            leaseController.abort(new Error('Model semaphore lease lost during renewal.'));
          }
          this.activePermits.delete(ownerToken);
          return false;
        }
        return true;
      } catch (err) {
        stopRenewTimer();
        if (!leaseController.signal.aborted) {
          leaseController.abort(err instanceof Error ? err : new Error('Lease renewal failed.'));
        }
        this.activePermits.delete(ownerToken);
        return false;
      }
    };

    const release = async (): Promise<boolean> => {
      if (released) {
        return false;
      }
      released = true;
      stopRenewTimer();
      this.activePermits.delete(ownerToken);
      try {
        const res = await this.redis.eval(RELEASE_SLOT_LUA, 1, this.slotsKey, ownerToken);
        return Number(res) === 1;
      } catch {
        return false;
      }
    };

    if (this.autoRenew) {
      renewTimer = setInterval(() => {
        void renew();
      }, this.renewIntervalMs);
      renewTimer.unref();
    }

    const permit: AcquiredSemaphorePermit = {
      ownerToken,
      activeCount,
      fence,
      leaseSignal: leaseController.signal,
      renew,
      release,
    };
    this.activePermits.set(ownerToken, permit);
    return permit;
  }

  async runWithLimit<T>(
    fn: (leaseSignal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    onActiveObserved?: (activeCount: number) => void
  ): Promise<T> {
    const permit = await this.acquire(signal);
    onActiveObserved?.(permit.activeCount);
    try {
      return await fn(permit.leaseSignal);
    } finally {
      await permit.release();
    }
  }

  /**
   * Aborts and releases any permits currently held by this worker process (e.g. during shutdown).
   */
  async releaseAllOwned(): Promise<number> {
    const permits = Array.from(this.activePermits.values());
    let releasedCount = 0;
    for (const permit of permits) {
      if (await permit.release()) {
        releasedCount++;
      }
    }
    return releasedCount;
  }
}
