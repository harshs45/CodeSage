import Redis from 'ioredis';
import { RedisQueueConfig } from '../config';
import { buildQueueKeyNamespace } from '../queue/supersedeRegistry';

export function buildWorkerHeartbeatKey(
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>
): string {
  return `${buildQueueKeyNamespace(config)}:worker:heartbeat`;
}

/**
 * Writes a short-TTL worker presence marker (worker ID + Redis server time)
 * for informational display in GET /ready. Contains zero code, diffs, or secrets.
 */
export async function writeWorkerHeartbeat(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>,
  workerId: string,
  ttlSec: number
): Promise<void> {
  const ttl = Math.max(5, Math.floor(ttlSec));
  const key = buildWorkerHeartbeatKey(config);
  const timeParts = await redis.time().catch(() => [String(Math.floor(Date.now() / 1000)), '0']);
  const serverTimeMs = Number(timeParts[0]) * 1000 + Math.floor(Number(timeParts[1]) / 1000);
  const value = JSON.stringify({
    workerId,
    updatedAtMs: Number.isFinite(serverTimeMs) ? serverTimeMs : Date.now(),
  });
  await redis.set(key, value, 'EX', ttl);
}

export async function clearWorkerHeartbeat(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>
): Promise<void> {
  await redis.del(buildWorkerHeartbeatKey(config)).catch(() => {});
}

export async function readWorkerHeartbeatStatus(
  redis: Redis,
  config: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>
): Promise<'online' | 'offline'> {
  try {
    const val = await redis.get(buildWorkerHeartbeatKey(config));
    return val !== null && val.length > 0 ? 'online' : 'offline';
  } catch {
    return 'offline';
  }
}
