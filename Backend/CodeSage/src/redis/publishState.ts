import crypto from 'node:crypto';
import Redis from 'ioredis';
import { CheckRunCompletionClaim, CheckRunStateStore, OpenCheckRunEntry } from '../checks/checkRunPublisher';
import { RedisQueueConfig } from '../config';
import { buildQueueKeyNamespace } from '../queue/supersedeRegistry';

export const DEFAULT_PUBLISH_LOCK_TTL_MS = 60_000;
export const DEFAULT_CHECK_RUN_STATE_TTL_SEC = 7 * 24 * 60 * 60;

export interface LogicalReviewIdentity {
  installationId: number;
  repositoryId: number | string;
  pullNumber: number;
  headSha: string;
}

export interface PersistedCheckRunRecord extends OpenCheckRunEntry {
  repositoryId: string;
  pullNumber: number;
  jobId?: string;
  checkRunName: string;
  externalId: string;
  status: 'in_progress' | 'completed';
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AcquiredPublishLock {
  ownerToken: string;
  fence: number;
  lockSignal: AbortSignal;
  renew: () => Promise<boolean>;
  release: () => Promise<boolean>;
}

export function buildLogicalReviewHash(identity: LogicalReviewIdentity): string {
  return crypto
    .createHash('sha256')
    .update(
      `${identity.installationId}:${identity.repositoryId}:${identity.pullNumber}:${identity.headSha.toLowerCase()}`
    )
    .digest('hex');
}

const ACQUIRE_PUBLISH_LOCK_LUA = `
local lockKey = KEYS[1]
local fenceKey = KEYS[2]
local ownerToken = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)

local current = redis.call('GET', lockKey)
if current then
  local _, expStr = string.match(current, '^([^|]+)|(%d+)|(%d+)$')
  local exp = expStr and tonumber(expStr) or 0
  if exp > nowMs then
    return { 0, 0 }
  end
end

local fence = redis.call('INCR', fenceKey)
redis.call('EXPIRE', fenceKey, 86400)
local expAt = nowMs + ttlMs
local value = string.format('%s|%.0f|%.0f', ownerToken, expAt, fence)
redis.call('SET', lockKey, value, 'PX', math.max(1000, math.ceil(ttlMs * 2)))
return { 1, fence }
`;

const RENEW_PUBLISH_LOCK_LUA = `
local lockKey = KEYS[1]
local ownerToken = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)

local current = redis.call('GET', lockKey)
if not current then
  return 0
end

local storedOwner, expStr, fenceStr = string.match(current, '^([^|]+)|(%d+)|(%d+)$')
if storedOwner ~= ownerToken then
  return 0
end

local exp = expStr and tonumber(expStr) or 0
if exp <= nowMs then
  redis.call('DEL', lockKey)
  return 0
end

local expAt = nowMs + ttlMs
local nextValue = string.format('%s|%.0f|%s', ownerToken, expAt, fenceStr)
redis.call('SET', lockKey, nextValue, 'PX', math.max(1000, math.ceil(ttlMs * 2)))
return 1
`;

const RELEASE_PUBLISH_LOCK_LUA = `
local lockKey = KEYS[1]
local ownerToken = ARGV[1]

local current = redis.call('GET', lockKey)
if not current then
  return 0
end

local storedOwner = string.match(current, '^([^|]+)|')
if storedOwner ~= ownerToken then
  return 0
end

return redis.call('DEL', lockKey)
`;

const CLAIM_COMPLETION_LUA = `
local openHashKey = KEYS[1]
local completedKey = KEYS[2]
local checkRunIdStr = ARGV[1]
local ttlSec = tonumber(ARGV[2])

if redis.call('HEXISTS', completedKey, checkRunIdStr) == 1 then
  return 'already_completed'
end

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)
redis.call('HSET', completedKey, checkRunIdStr, string.format('%.0f', nowMs))
redis.call('EXPIRE', completedKey, ttlSec)

local removed = redis.call('HDEL', openHashKey, checkRunIdStr)
if removed == 1 then
  return 'claimed'
end
return 'untracked'
`;

const DEFAULT_WAIT_SLEEP = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Atomic, owner-checked, renewable Redis lock scoped to one logical review
 * (`installationId + repositoryId + pullNumber + headSha`), timed via Redis TIME.
 */
export class RedisPublishLockManager {
  private readonly redis: Redis;
  private readonly ns: string;
  private readonly defaultTtlMs: number;
  private readonly autoRenew: boolean;
  private readonly activeLocks = new Map<string, AcquiredPublishLock>();

  constructor(
    redis: Redis,
    config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
    options: { defaultTtlMs?: number; autoRenew?: boolean } = {}
  ) {
    this.redis = redis;
    this.ns = buildQueueKeyNamespace(config);
    this.defaultTtlMs = Math.max(50, Math.floor(options.defaultTtlMs ?? DEFAULT_PUBLISH_LOCK_TTL_MS));
    this.autoRenew = options.autoRenew ?? true;
  }

  private keysFor(identity: LogicalReviewIdentity): { lockKey: string; fenceKey: string } {
    const hash = buildLogicalReviewHash(identity);
    return {
      lockKey: `${this.ns}:publish:lock:${hash}`,
      fenceKey: `${this.ns}:publish:fence:${hash}`,
    };
  }

  async tryAcquire(
    identity: LogicalReviewIdentity,
    ttlMs = this.defaultTtlMs
  ): Promise<AcquiredPublishLock | null> {
    const ownerToken = `pub_${crypto.randomUUID()}`;
    const { lockKey, fenceKey } = this.keysFor(identity);
    const res = (await this.redis.eval(
      ACQUIRE_PUBLISH_LOCK_LUA,
      2,
      lockKey,
      fenceKey,
      ownerToken,
      String(ttlMs)
    )) as [number, number];

    if (Number(res?.[0]) !== 1) {
      return null;
    }

    const fence = Number(res[1]) || 1;
    const lockController = new AbortController();
    let released = false;
    let renewTimer: NodeJS.Timeout | undefined;

    const stopRenew = () => {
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
        const ok = await this.redis.eval(
          RENEW_PUBLISH_LOCK_LUA,
          1,
          lockKey,
          ownerToken,
          String(ttlMs)
        );
        if (Number(ok) !== 1) {
          stopRenew();
          if (!lockController.signal.aborted) {
            lockController.abort(new Error('Publish lock lease lost during renewal.'));
          }
          this.activeLocks.delete(ownerToken);
          return false;
        }
        return true;
      } catch (err) {
        stopRenew();
        if (!lockController.signal.aborted) {
          lockController.abort(err instanceof Error ? err : new Error('Publish lock renewal error.'));
        }
        this.activeLocks.delete(ownerToken);
        return false;
      }
    };

    const release = async (): Promise<boolean> => {
      if (released) {
        return false;
      }
      released = true;
      stopRenew();
      this.activeLocks.delete(ownerToken);
      try {
        const ok = await this.redis.eval(RELEASE_PUBLISH_LOCK_LUA, 1, lockKey, ownerToken);
        return Number(ok) === 1;
      } catch {
        return false;
      }
    };

    if (this.autoRenew) {
      const intervalMs = Math.max(20, Math.floor(ttlMs / 3));
      renewTimer = setInterval(() => {
        void renew();
      }, intervalMs);
      renewTimer.unref();
    }

    const lockHandle: AcquiredPublishLock = {
      ownerToken,
      fence,
      lockSignal: lockController.signal,
      renew,
      release,
    };
    this.activeLocks.set(ownerToken, lockHandle);
    return lockHandle;
  }

  async acquire(
    identity: LogicalReviewIdentity,
    options: { ttlMs?: number; waitTimeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<AcquiredPublishLock> {
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    const waitDeadline = Date.now() + (options.waitTimeoutMs ?? ttlMs);

    for (;;) {
      if (options.signal?.aborted) {
        const err = new Error('Publish lock acquisition aborted.');
        err.name = 'AbortError';
        throw err;
      }
      const lock = await this.tryAcquire(identity, ttlMs);
      if (lock) {
        return lock;
      }
      if (Date.now() >= waitDeadline) {
        throw new Error('Timed out waiting for Redis publish lock.');
      }
      await DEFAULT_WAIT_SLEEP(45 + Math.floor(Math.random() * 45));
    }
  }

  async withLock<T>(
    identity: LogicalReviewIdentity,
    fn: (lock: AcquiredPublishLock) => Promise<T>,
    options: { ttlMs?: number; waitTimeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    const lock = await this.acquire(identity, options);
    try {
      return await fn(lock);
    } finally {
      await lock.release();
    }
  }

  async releaseAllOwned(): Promise<number> {
    let count = 0;
    for (const lock of Array.from(this.activeLocks.values())) {
      if (await lock.release()) {
        count++;
      }
    }
    return count;
  }
}

/**
 * Durable Redis-backed Check Run state store (identifiers, status markers, timestamps only —
 * zero diffs, source code, finding messages, or secrets). Replaces process-local OpenCheckRunRegistry.
 */
export class RedisCheckRunStateStore implements CheckRunStateStore {
  private readonly redis: Redis;
  private readonly ns: string;
  private readonly ttlSec: number;

  constructor(
    redis: Redis,
    config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
    ttlSec = DEFAULT_CHECK_RUN_STATE_TTL_SEC
  ) {
    this.redis = redis;
    this.ns = buildQueueKeyNamespace(config);
    this.ttlSec = Math.max(300, Math.floor(ttlSec));
  }

  private openHashKey(): string {
    return `${this.ns}:publish:open_runs`;
  }

  private completedKey(): string {
    return `${this.ns}:publish:completed_claims`;
  }

  private reviewMapKey(identity: LogicalReviewIdentity): string {
    return `${this.ns}:publish:review:${buildLogicalReviewHash(identity)}`;
  }

  private async getServerNowMs(): Promise<number> {
    const t = await this.redis.time();
    return Number(t[0]) * 1000 + Math.floor(Number(t[1]) / 1000);
  }

  async register(entry: OpenCheckRunEntry): Promise<void> {
    const nowMs = await this.getServerNowMs();
    const record: PersistedCheckRunRecord = {
      ...entry,
      repositoryId: String(entry.repositoryId ?? '0'),
      pullNumber: entry.pullNumber ?? 0,
      checkRunName: entry.checkRunName ?? 'CodeSage Review',
      externalId: entry.externalId ?? '',
      status: 'in_progress',
      createdAtMs: entry.createdAtMs ?? nowMs,
      updatedAtMs: nowMs,
    };

    const serialized = JSON.stringify(record);
    await this.redis.hset(this.openHashKey(), String(entry.checkRunId), serialized);
    await this.redis.expire(this.openHashKey(), this.ttlSec);

    if (entry.repositoryId !== undefined && entry.pullNumber !== undefined) {
      const reviewKey = this.reviewMapKey({
        installationId: entry.installationId,
        repositoryId: entry.repositoryId,
        pullNumber: entry.pullNumber,
        headSha: entry.headSha,
      });
      await this.redis.hset(reviewKey, {
        checkRunId: String(entry.checkRunId),
        installationId: String(entry.installationId),
        owner: entry.owner,
        repo: entry.repo,
        repositoryId: String(entry.repositoryId),
        pullNumber: String(entry.pullNumber),
        headSha: entry.headSha,
        deliveryId: entry.deliveryId,
        jobId: entry.jobId ?? '',
        externalId: entry.externalId ?? '',
        status: 'in_progress',
        updatedAtMs: String(nowMs),
      });
      await this.redis.expire(reviewKey, this.ttlSec);
    }
  }

  async getCheckRunIdForReview(identity: LogicalReviewIdentity): Promise<number | undefined> {
    const raw = await this.redis.hget(this.reviewMapKey(identity), 'checkRunId');
    if (!raw) {
      return undefined;
    }
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  async unregister(checkRunId: number): Promise<void> {
    const raw = await this.redis.hget(this.openHashKey(), String(checkRunId));
    await this.redis.hdel(this.openHashKey(), String(checkRunId));
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as PersistedCheckRunRecord;
        const reviewKey = this.reviewMapKey({
          installationId: parsed.installationId,
          repositoryId: parsed.repositoryId,
          pullNumber: parsed.pullNumber,
          headSha: parsed.headSha,
        });
        const nowMs = await this.getServerNowMs();
        await this.redis.hset(reviewKey, {
          status: 'completed',
          updatedAtMs: String(nowMs),
        });
      } catch {
        // Ignore malformed historical entry
      }
    }
  }

  async isCompleted(checkRunId: number): Promise<boolean> {
    const exists = await this.redis.hexists(this.completedKey(), String(checkRunId));
    return exists === 1;
  }

  async claimCompletion(checkRunId: number): Promise<CheckRunCompletionClaim> {
    const res = await this.redis.eval(
      CLAIM_COMPLETION_LUA,
      2,
      this.openHashKey(),
      this.completedKey(),
      String(checkRunId),
      String(this.ttlSec)
    );
    if (res === 'claimed' || res === 'already_completed') {
      return res;
    }
    return 'untracked';
  }

  async releaseCompletionClaim(checkRunId: number): Promise<void> {
    await this.redis.hdel(this.completedKey(), String(checkRunId));
  }

  async claimAllOpen(): Promise<OpenCheckRunEntry[]> {
    const entries = await this.listOpen();
    const claimed: OpenCheckRunEntry[] = [];
    for (const entry of entries) {
      const claim = await this.claimCompletion(entry.checkRunId);
      if (claim === 'claimed') {
        claimed.push(entry);
      }
    }
    return claimed;
  }

  async listOpen(): Promise<OpenCheckRunEntry[]> {
    const all = await this.redis.hgetall(this.openHashKey());
    const result: OpenCheckRunEntry[] = [];
    for (const raw of Object.values(all)) {
      try {
        result.push(JSON.parse(raw) as PersistedCheckRunRecord);
      } catch {
        // Skip corrupted record cleanly
      }
    }
    return result;
  }
}
