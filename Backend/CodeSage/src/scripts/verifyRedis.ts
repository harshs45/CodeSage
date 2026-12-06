import 'dotenv/config';
import { isRedisVersionLowerThan, RedisConnection } from 'bullmq';
import Redis from 'ioredis';
import { loadRedisQueueConfig } from '../config';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  redactRedisUrl,
} from '../redis/connection';
import { sanitizeSingleLine } from '../sanitizer';

export interface RedisVerificationReport {
  redactedTarget: string;
  engine: 'redis' | 'valkey' | 'dragonfly';
  version: string;
  minimumVersion: string;
  recommendedMinimumVersion: string;
  maxmemoryPolicy: string;
}

export interface VerifyRedisClient {
  ping: () => Promise<string>;
  info: (section: string) => Promise<string>;
  config: (subcommand: 'GET', parameter: string) => Promise<unknown>;
}

function extractServerVersion(infoText: string): {
  engine: 'redis' | 'valkey' | 'dragonfly';
  version: string;
} {
  const lines = infoText.split(/\r?\n/);
  let engine: 'redis' | 'valkey' | 'dragonfly' = 'redis';
  let redisVersion: string | undefined;
  let valkeyVersion: string | undefined;
  let dragonflyVersion: string | undefined;

  for (const line of lines) {
    if (line.startsWith('valkey_version:')) {
      valkeyVersion = line.slice('valkey_version:'.length).trim();
    } else if (line.startsWith('dragonfly_version:')) {
      dragonflyVersion = line.slice('dragonfly_version:'.length).trim();
    } else if (line.startsWith('redis_version:')) {
      redisVersion = line.slice('redis_version:'.length).trim();
    }
  }

  if (dragonflyVersion) {
    engine = 'dragonfly';
    return { engine, version: dragonflyVersion };
  }
  if (valkeyVersion) {
    engine = 'valkey';
    return { engine, version: valkeyVersion };
  }
  if (redisVersion) {
    return { engine, version: redisVersion };
  }
  throw new Error('Could not determine Redis server version from INFO output.');
}

function parseMaxmemoryPolicyResponse(result: unknown): string {
  if (Array.isArray(result)) {
    for (let i = 0; i < result.length - 1; i += 2) {
      if (String(result[i]).toLowerCase() === 'maxmemory-policy') {
        return String(result[i + 1]).trim();
      }
    }
    if (result.length === 2) {
      return String(result[1]).trim();
    }
  } else if (typeof result === 'object' && result !== null) {
    const rec = result as Record<string, unknown>;
    if (rec['maxmemory-policy'] !== undefined) {
      return String(rec['maxmemory-policy']).trim();
    }
  }
  throw new Error('Unexpected response from CONFIG GET maxmemory-policy.');
}

export async function verifyRedisInstance(
  client: VerifyRedisClient,
  redactedTarget: string,
  logger: { log: (msg: string) => void; warn?: (msg: string) => void } = console
): Promise<RedisVerificationReport> {
  const pong = await client.ping();
  if (pong.trim().toUpperCase() !== 'PONG') {
    throw new Error(`Expected PING -> PONG, received: ${sanitizeSingleLine(pong, 40)}`);
  }

  const infoText = await client.info('server');
  const { engine, version } = extractServerVersion(infoText);
  const minimumVersion = RedisConnection.minimumVersion;
  const recommendedMinimumVersion = RedisConnection.recommendedMinimumVersion;

  if (isRedisVersionLowerThan(version, minimumVersion, engine)) {
    throw new Error(
      `Redis version ${version} (${engine}) is below BullMQ minimum required version ${minimumVersion}.`
    );
  }
  if (isRedisVersionLowerThan(version, recommendedMinimumVersion, engine)) {
    logger.warn?.(
      `WARNING: Redis version ${version} (${engine}) is below BullMQ recommended minimum ${recommendedMinimumVersion}.`
    );
  }

  let rawPolicyResult: unknown;
  try {
    rawPolicyResult = await client.config('GET', 'maxmemory-policy');
  } catch (err) {
    const safeErr = sanitizeSingleLine(
      err instanceof Error ? err.message : 'CONFIG command rejected',
      150
    );
    throw new Error(
      `CONFIG GET maxmemory-policy failed or is blocked by provider (${safeErr}). Confirm maxmemory-policy is set to "noeviction" in the Redis provider dashboard.`
    );
  }

  const maxmemoryPolicy = parseMaxmemoryPolicyResponse(rawPolicyResult);
  if (maxmemoryPolicy !== 'noeviction') {
    throw new Error(
      `Invalid Redis maxmemory-policy "${sanitizeSingleLine(maxmemoryPolicy, 60)}": BullMQ requires "noeviction".`
    );
  }

  return {
    redactedTarget,
    engine,
    version,
    minimumVersion,
    recommendedMinimumVersion,
    maxmemoryPolicy,
  };
}

async function main(): Promise<void> {
  let config;
  try {
    config = loadRedisQueueConfig(process.env, { requireRedisUrl: false });
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Invalid Redis configuration.');
    process.exitCode = 1;
    return;
  }

  const redactedTarget = redactRedisUrl(config.redisUrl);
  let client: Redis | null = null;
  try {
    client = createRedisProducerConnection({
      redisUrl: config.redisUrl,
      enqueueTimeoutMs: Math.max(config.enqueueTimeoutMs, 3000),
      lazyConnect: true,
      logger: {
        error: (msg) => console.error(msg),
      },
    });
    await client.connect();

    const verifyClient: VerifyRedisClient = {
      ping: () => client!.ping(),
      info: (section: string) => client!.info(section),
      config: (subcommand: 'GET', parameter: string) => client!.config(subcommand, parameter),
    };

    const report = await verifyRedisInstance(verifyClient, redactedTarget, console);
    console.log(
      `Redis verification PASSED (target=${report.redactedTarget}, engine=${report.engine}, version=${report.version}, minimum=${report.minimumVersion}, maxmemory-policy=${report.maxmemoryPolicy})`
    );
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    console.error(`Redis verification FAILED (target=${redactedTarget}): ${sanitizeSingleLine(redactRedisUrl(rawMsg), 300)}`);
    process.exitCode = 1;
  } finally {
    if (client) {
      await closeRedisConnection(client);
    }
  }
}

if (require.main === module) {
  void main();
}
