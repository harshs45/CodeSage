import crypto from 'node:crypto';
import Redis from 'ioredis';
import { RedisQueueConfig } from '../config';

export const DEFAULT_SUPERSEDE_TTL_SEC = 48 * 60 * 60;

export interface PrIdentity {
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
}

export interface PrSupersedeHint {
  latestHeadSha: string;
  latestJobId: string;
  updatedAtMs: number;
}

export interface RegisterPrShaResult {
  prHash: string;
  previousHeadSha: string | null;
  stalePendingJobIds: string[];
  updatedAtMs: number;
}

const SHA_HEX_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function assertPositiveInt(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${field}: expected positive integer.`);
  }
  return value;
}

function normalizeSha(sha: string): string {
  const trimmed = sha.trim().toLowerCase();
  if (!SHA_HEX_REGEX.test(trimmed)) {
    throw new Error('Invalid headSha: expected 40 or 64 hex characters.');
  }
  return trimmed;
}

/**
 * Computes the installation-isolated SHA-256 hash identifying a PR across Redis keys.
 */
export function buildPrSupersedeHash(identity: PrIdentity): string {
  const installationId = assertPositiveInt(identity.installationId, 'installationId');
  const repositoryId = assertPositiveInt(identity.repositoryId, 'repositoryId');
  const pullRequestNumber = assertPositiveInt(identity.pullRequestNumber, 'pullRequestNumber');
  return crypto
    .createHash('sha256')
    .update(`${installationId}:${repositoryId}:${pullRequestNumber}`)
    .digest('hex');
}

export function buildQueueKeyNamespace(config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>): string {
  const root = config.queuePrefix && config.queuePrefix.length > 0 ? config.queuePrefix : 'bull';
  return `${root}:${config.queueName}`;
}

export function buildPrSupersedeKeys(
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
  identity: PrIdentity
): { prHash: string; hintKey: string; pendingKey: string } {
  const prHash = buildPrSupersedeHash(identity);
  const ns = buildQueueKeyNamespace(config);
  return {
    prHash,
    hintKey: `${ns}:supersede:pr:${prHash}`,
    pendingKey: `${ns}:supersede:pending:${prHash}`,
  };
}

/**
 * Atomically records the latest head SHA hint observed from a verified webhook using Redis TIME
 * and returns any tracked pending jobIds for OTHER SHAs of the same PR so callers can remove
 * stale waiting/delayed jobs. Never compares SHAs lexicographically.
 */
const REGISTER_PR_SHA_LUA = `
local hintKey = KEYS[1]
local pendingKey = KEYS[2]
local newSha = ARGV[1]
local newJobId = ARGV[2]
local ttlSec = tonumber(ARGV[3])

local timeParts = redis.call('TIME')
local nowMs = tonumber(timeParts[1]) * 1000 + math.floor(tonumber(timeParts[2]) / 1000)

local prevSha = redis.call('HGET', hintKey, 'latestHeadSha')
if not prevSha then
  prevSha = ''
end

redis.call('HSET', hintKey,
  'latestHeadSha', newSha,
  'latestJobId', newJobId,
  'updatedAtMs', tostring(nowMs)
)
redis.call('EXPIRE', hintKey, ttlSec)

local staleJobIds = {}
local entries = redis.call('HGETALL', pendingKey)
for i = 1, #entries, 2 do
  local existingJobId = entries[i]
  local existingSha = entries[i + 1]
  if existingJobId ~= newJobId and existingSha ~= newSha then
    table.insert(staleJobIds, existingJobId)
    redis.call('HDEL', pendingKey, existingJobId)
  end
end

redis.call('HSET', pendingKey, newJobId, newSha)
redis.call('EXPIRE', pendingKey, ttlSec)

return { prevSha, tostring(nowMs), unpack(staleJobIds) }
`;

const CLEAR_PENDING_JOB_LUA = `
local pendingKey = KEYS[1]
local jobId = ARGV[1]
return redis.call('HDEL', pendingKey, jobId)
`;

export async function registerPrSupersedeHint(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
  identity: PrIdentity,
  headSha: string,
  jobId: string,
  ttlSec = DEFAULT_SUPERSEDE_TTL_SEC
): Promise<RegisterPrShaResult> {
  const normalizedSha = normalizeSha(headSha);
  const { prHash, hintKey, pendingKey } = buildPrSupersedeKeys(config, identity);

  const rawResult = (await redis.eval(
    REGISTER_PR_SHA_LUA,
    2,
    hintKey,
    pendingKey,
    normalizedSha,
    jobId,
    String(Math.max(60, Math.floor(ttlSec)))
  )) as string[];

  const previousHeadSha = rawResult[0] && rawResult[0].length > 0 ? rawResult[0] : null;
  const updatedAtMs = Number(rawResult[1] ?? '0');
  const stalePendingJobIds = rawResult.slice(2).filter((id) => typeof id === 'string' && id.length > 0);

  return {
    prHash,
    previousHeadSha,
    stalePendingJobIds,
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
  };
}

export async function readPrSupersedeHint(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
  identity: PrIdentity
): Promise<PrSupersedeHint | null> {
  const { hintKey } = buildPrSupersedeKeys(config, identity);
  const data = await redis.hgetall(hintKey);
  if (!data || !data.latestHeadSha) {
    return null;
  }
  const updatedAtMs = Number(data.updatedAtMs ?? '0');
  return {
    latestHeadSha: data.latestHeadSha,
    latestJobId: data.latestJobId ?? '',
    updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
  };
}

export async function clearPendingPrJob(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
  identity: PrIdentity,
  jobId: string
): Promise<number> {
  const { pendingKey } = buildPrSupersedeKeys(config, identity);
  const removed = await redis.eval(CLEAR_PENDING_JOB_LUA, 1, pendingKey, jobId);
  return Number(removed) || 0;
}
