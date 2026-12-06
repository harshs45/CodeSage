import crypto from 'node:crypto';
import Redis from 'ioredis';
import { RedisQueueConfig } from '../config';
import { buildQueueKeyNamespace } from '../queue/supersedeRegistry';
import { DistributedBudgetReservation, DistributedTokenBudget } from '../reviewer/baseReviewer';
import { MAX_RATE_LIMIT_COOLDOWN_MS } from '../reviewer/concurrencyLimiter';
import { sanitizeSingleLine } from '../sanitizer';

export const DEFAULT_BUDGET_RESERVATION_TTL_MS = 90_000;

export interface RedisGroqBudgetOptions {
  tpmLimit?: number;
  rpmLimit?: number;
  reservationTtlMs?: number;
  maxCooldownMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  randomFn?: () => number;
  logger?: { log: (message: string) => void; error?: (message: string) => void };
}

export interface GroqUsageSnapshot {
  minuteIdx: number;
  usedTokens: number;
  usedRequests: number;
  inFlightTokens: number;
  inFlightRequests: number;
  cooldownRemainingMs: number;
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
    throw createAbortError('Account budget wait aborted.');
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
      reject(createAbortError('Account budget wait aborted.'));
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

const RESERVE_BUDGET_LUA = `
local usageKey = KEYS[1]
local resKey = KEYS[2]
local cooldownKey = KEYS[3]

local reservationId = ARGV[1]
local estPrompt = tonumber(ARGV[2])
local desiredCompletion = tonumber(ARGV[3])
local minCompletion = tonumber(ARGV[4])
local tpmLimit = tonumber(ARGV[5])
local rpmLimit = tonumber(ARGV[6])
local leaseTtlMs = tonumber(ARGV[7])
local ownerId = ARGV[8]

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local currentMinute = math.floor(nowMs / 60000)
local nextMinuteMs = (currentMinute + 1) * 60000

local cooldownRaw = redis.call('GET', cooldownKey)
if cooldownRaw then
  local cooldownUntil = tonumber(cooldownRaw) or 0
  if cooldownUntil > nowMs then
    return { 'COOLDOWN', string.format('%.0f', cooldownUntil - nowMs), '0', '0' }
  end
end

local storedMinRaw = redis.call('HGET', usageKey, 'minuteIdx')
local storedMin = storedMinRaw and tonumber(storedMinRaw) or -1
local usedTokens = 0
local usedRequests = 0
if storedMin == currentMinute then
  usedTokens = tonumber(redis.call('HGET', usageKey, 'usedTokens')) or 0
  usedRequests = tonumber(redis.call('HGET', usageKey, 'usedRequests')) or 0
else
  redis.call('HSET', usageKey,
    'minuteIdx', string.format('%.0f', currentMinute),
    'usedTokens', '0',
    'usedRequests', '0'
  )
end

local inFlightTokens = 0
local inFlightRequests = 0
local entries = redis.call('HGETALL', resKey)
for i = 1, #entries, 2 do
  local id = entries[i]
  local val = entries[i + 1]
  local _, pStr, cStr, expStr, mStr = string.match(val, '^([^:]+):(%d+):(%d+):(%d+):(%d+)$')
  local exp = expStr and tonumber(expStr) or 0
  local mIdx = mStr and tonumber(mStr) or -1
  if exp <= nowMs then
    redis.call('HDEL', resKey, id)
  elseif mIdx == currentMinute then
    inFlightTokens = inFlightTokens + (tonumber(pStr) or 0) + (tonumber(cStr) or 0)
    inFlightRequests = inFlightRequests + 1
  end
end

if rpmLimit > 0 and (usedRequests + inFlightRequests + 1) > rpmLimit then
  return { 'WINDOW_EXHAUSTED', string.format('%.0f', math.max(50, nextMinuteMs - nowMs)), '0', '0' }
end

local committedCompletion = desiredCompletion
if tpmLimit > 0 then
  local available = tpmLimit - usedTokens - inFlightTokens
  if available < (estPrompt + minCompletion) then
    return { 'WINDOW_EXHAUSTED', string.format('%.0f', math.max(50, nextMinuteMs - nowMs)), '0', string.format('%.0f', available) }
  end
  committedCompletion = math.min(desiredCompletion, available - estPrompt)
  if committedCompletion < minCompletion then
    return { 'WINDOW_EXHAUSTED', string.format('%.0f', math.max(50, nextMinuteMs - nowMs)), '0', string.format('%.0f', available) }
  end
end

local expiresAt = nowMs + leaseTtlMs
local encoded = string.format('%s:%.0f:%.0f:%.0f:%.0f', ownerId, estPrompt, committedCompletion, expiresAt, currentMinute)
redis.call('HSET', resKey, reservationId, encoded)
local ttlSec = math.max(120, math.ceil((leaseTtlMs * 2) / 1000))
redis.call('EXPIRE', usageKey, ttlSec)
redis.call('EXPIRE', resKey, ttlSec)

return { 'OK', string.format('%.0f', estPrompt), string.format('%.0f', committedCompletion), string.format('%.0f', nowMs) }
`;

const SETTLE_BUDGET_LUA = `
local usageKey = KEYS[1]
local resKey = KEYS[2]

local reservationId = ARGV[1]
local actualPrompt = math.max(0, tonumber(ARGV[2]) or 0)
local actualCompletion = math.max(0, tonumber(ARGV[3]) or 0)
local ownerId = ARGV[4]

local existing = redis.call('HGET', resKey, reservationId)
if not existing then
  return 0
end

local storedOwner, _, _, _, mStr = string.match(existing, '^([^:]+):(%d+):(%d+):(%d+):(%d+)$')
if storedOwner ~= ownerId then
  return 0
end
redis.call('HDEL', resKey, reservationId)

local resMinute = mStr and tonumber(mStr) or -1

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local currentMinute = math.floor(nowMs / 60000)

local storedMinRaw = redis.call('HGET', usageKey, 'minuteIdx')
local storedMin = storedMinRaw and tonumber(storedMinRaw) or -1
if storedMin ~= currentMinute then
  redis.call('HSET', usageKey,
    'minuteIdx', string.format('%.0f', currentMinute),
    'usedTokens', '0',
    'usedRequests', '0'
  )
end

if resMinute == currentMinute then
  redis.call('HINCRBY', usageKey, 'usedTokens', actualPrompt + actualCompletion)
  redis.call('HINCRBY', usageKey, 'usedRequests', 1)
  redis.call('EXPIRE', usageKey, 180)
end

return 1
`;

const RELEASE_BUDGET_LUA = `
local resKey = KEYS[1]
local reservationId = ARGV[1]
local ownerId = ARGV[2]

local existing = redis.call('HGET', resKey, reservationId)
if not existing then
  return 0
end

local storedOwner = string.match(existing, '^([^:]+):')
if storedOwner ~= ownerId then
  return 0
end

return redis.call('HDEL', resKey, reservationId)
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

const GET_SNAPSHOT_LUA = `
local usageKey = KEYS[1]
local resKey = KEYS[2]
local cooldownKey = KEYS[3]

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
local currentMinute = math.floor(nowMs / 60000)

local storedMinRaw = redis.call('HGET', usageKey, 'minuteIdx')
local storedMin = storedMinRaw and tonumber(storedMinRaw) or -1
local usedTokens = 0
local usedRequests = 0
if storedMin == currentMinute then
  usedTokens = tonumber(redis.call('HGET', usageKey, 'usedTokens')) or 0
  usedRequests = tonumber(redis.call('HGET', usageKey, 'usedRequests')) or 0
end

local inFlightTokens = 0
local inFlightRequests = 0
local entries = redis.call('HGETALL', resKey)
for i = 1, #entries, 2 do
  local id = entries[i]
  local val = entries[i + 1]
  local _, pStr, cStr, expStr, mStr = string.match(val, '^([^:]+):(%d+):(%d+):(%d+):(%d+)$')
  local exp = expStr and tonumber(expStr) or 0
  local mIdx = mStr and tonumber(mStr) or -1
  if exp <= nowMs then
    redis.call('HDEL', resKey, id)
  elseif mIdx == currentMinute then
    inFlightTokens = inFlightTokens + (tonumber(pStr) or 0) + (tonumber(cStr) or 0)
    inFlightRequests = inFlightRequests + 1
  end
end

local cooldownRemaining = 0
local cooldownRaw = redis.call('GET', cooldownKey)
if cooldownRaw then
  local cooldownUntil = tonumber(cooldownRaw) or 0
  if cooldownUntil > nowMs then
    cooldownRemaining = cooldownUntil - nowMs
  end
end

return {
  string.format('%.0f', currentMinute),
  string.format('%.0f', usedTokens),
  string.format('%.0f', usedRequests),
  string.format('%.0f', inFlightTokens),
  string.format('%.0f', inFlightRequests),
  string.format('%.0f', cooldownRemaining)
}
`;

/**
 * Atomic Redis-backed account TPM/RPM reservation, reconciliation, and 429 cooldown coordinator.
 * All window resets, cooldown timestamps, and reservation TTLs execute inside Lua using Redis TIME.
 */
export class RedisGroqAccountBudget implements DistributedTokenBudget {
  private readonly redis: Redis;
  private readonly usageKey: string;
  private readonly resKey: string;
  private readonly cooldownKey: string;
  private readonly tpmLimit: number;
  private readonly rpmLimit: number;
  private readonly reservationTtlMs: number;
  private readonly maxCooldownMs: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly logger?: { log: (message: string) => void; error?: (message: string) => void };
  private readonly workerInstanceId = `w_${crypto.randomUUID()}`;
  private readonly ownedReservationIds = new Set<string>();

  constructor(
    redis: Redis,
    config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
    options: RedisGroqBudgetOptions = {}
  ) {
    this.redis = redis;
    const ns = buildQueueKeyNamespace(config);
    this.usageKey = `${ns}:groq:window_usage`;
    this.resKey = `${ns}:groq:inflight_reservations`;
    this.cooldownKey = `${ns}:groq:cooldown_until`;

    this.tpmLimit = options.tpmLimit && options.tpmLimit > 0 ? Math.floor(options.tpmLimit) : 0;
    this.rpmLimit = options.rpmLimit && options.rpmLimit > 0 ? Math.floor(options.rpmLimit) : 0;
    this.reservationTtlMs = Math.max(
      100,
      Math.floor(options.reservationTtlMs ?? DEFAULT_BUDGET_RESERVATION_TTL_MS)
    );
    this.maxCooldownMs = Math.max(
      1000,
      Math.floor(options.maxCooldownMs ?? MAX_RATE_LIMIT_COOLDOWN_MS)
    );
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.randomFn = options.randomFn ?? Math.random;
    this.logger = options.logger;
  }

  async getUsageSnapshot(): Promise<GroqUsageSnapshot> {
    const raw = (await this.redis.eval(
      GET_SNAPSHOT_LUA,
      3,
      this.usageKey,
      this.resKey,
      this.cooldownKey
    )) as string[];

    return {
      minuteIdx: Number(raw[0] ?? '0') || 0,
      usedTokens: Number(raw[1] ?? '0') || 0,
      usedRequests: Number(raw[2] ?? '0') || 0,
      inFlightTokens: Number(raw[3] ?? '0') || 0,
      inFlightRequests: Number(raw[4] ?? '0') || 0,
      cooldownRemainingMs: Number(raw[5] ?? '0') || 0,
    };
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
    if (Number(raw?.[0]) === 1) {
      const rem = Number(raw?.[1] ?? '0');
      this.logger?.log(
        `Shared account budget cooldown set: cooldownMs=${rem}${source ? ` source=${sanitizeSingleLine(source, 40)}` : ''}`
      );
    }
  }

  async reserveForCall(params: {
    estimatedPromptTokens: number;
    desiredCompletionTokens: number;
    minCompletionTokens: number;
    deadlineAt?: number;
    signal?: AbortSignal;
    nowFn?: () => number;
  }): Promise<DistributedBudgetReservation | null> {
    const estPrompt = Math.max(0, Math.ceil(params.estimatedPromptTokens));
    const desiredCompletion = Math.max(1, Math.floor(params.desiredCompletionTokens));
    const minCompletion = Math.max(1, Math.min(desiredCompletion, Math.floor(params.minCompletionTokens)));
    const nowFn = params.nowFn ?? (() => Date.now());

    // Fast pre-check when static prompt + minimum output exceeds configured TPM limit altogether.
    if (this.tpmLimit > 0 && estPrompt + minCompletion > this.tpmLimit) {
      return null;
    }

    for (;;) {
      if (params.signal?.aborted) {
        throw createAbortError('Account budget reserve aborted.');
      }

      const reservationId = `res_${crypto.randomUUID()}`;
      const res = (await this.redis.eval(
        RESERVE_BUDGET_LUA,
        3,
        this.usageKey,
        this.resKey,
        this.cooldownKey,
        reservationId,
        String(estPrompt),
        String(desiredCompletion),
        String(minCompletion),
        String(this.tpmLimit),
        String(this.rpmLimit),
        String(this.reservationTtlMs),
        this.workerInstanceId
      )) as string[];

      const status = res[0];
      if (status === 'OK') {
        this.ownedReservationIds.add(reservationId);
        return {
          reservationId,
          committedPromptTokens: Number(res[1] ?? estPrompt),
          committedCompletionTokens: Number(res[2] ?? desiredCompletion),
        };
      }

      const waitMs = Math.max(25, Number(res[1] ?? '500') || 500) + Math.floor(this.randomFn() * 75);
      if (params.deadlineAt !== undefined) {
        const remainingDeadlineMs = params.deadlineAt - nowFn();
        if (remainingDeadlineMs <= 0 || waitMs >= remainingDeadlineMs) {
          return null;
        }
      }

      await sleepWithAbort(waitMs, params.signal, this.sleepFn);
    }
  }

  async settleReservation(
    reservationId: string,
    actualPromptTokens: number,
    actualCompletionTokens: number
  ): Promise<boolean> {
    this.ownedReservationIds.delete(reservationId);
    const res = await this.redis.eval(
      SETTLE_BUDGET_LUA,
      2,
      this.usageKey,
      this.resKey,
      reservationId,
      String(Math.max(0, Math.ceil(actualPromptTokens))),
      String(Math.max(0, Math.ceil(actualCompletionTokens))),
      this.workerInstanceId
    );
    return Number(res) === 1;
  }

  async releaseReservation(reservationId: string): Promise<boolean> {
    this.ownedReservationIds.delete(reservationId);
    const res = await this.redis.eval(
      RELEASE_BUDGET_LUA,
      1,
      this.resKey,
      reservationId,
      this.workerInstanceId
    );
    return Number(res) === 1;
  }

  /**
   * Releases all in-flight reservations still owned by this worker instance (on shutdown).
   */
  async releaseAllOwned(): Promise<number> {
    const ids = Array.from(this.ownedReservationIds);
    let releasedCount = 0;
    for (const id of ids) {
      if (await this.releaseReservation(id).catch(() => false)) {
        releasedCount++;
      }
    }
    return releasedCount;
  }
}
