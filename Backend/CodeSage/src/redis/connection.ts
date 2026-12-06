import Redis, { RedisOptions } from 'ioredis';
import { sanitizeSingleLine } from '../sanitizer';

export interface RedisLogger {
  log?: (message: string) => void;
  error?: (message: string) => void;
}

const REDIS_URL_CREDENTIAL_REGEX = /(rediss?:\/\/)([^:@/\s]*:)?[^@/\s]+@/gi;
const REDIS_QUERY_SECRET_REGEX = /([?&](?:password|pass|token|secret|auth)=)[^&\s]+/gi;

/**
 * Redacts passwords and query auth parameters from Redis URLs and error text.
 */
export function redactRedisUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'redis:' || parsed.protocol === 'rediss:') {
      if (parsed.password) {
        parsed.password = '****';
      }
      for (const key of ['password', 'pass', 'token', 'secret', 'auth']) {
        if (parsed.searchParams.has(key)) {
          parsed.searchParams.set(key, '****');
        }
      }
      return parsed.toString();
    }
  } catch {
    // Fall back to regex redaction for partial URLs or multi-word error messages.
  }

  return trimmed
    .replace(REDIS_URL_CREDENTIAL_REGEX, '$1$2****@')
    .replace(REDIS_QUERY_SECRET_REGEX, '$1****');
}

/**
 * Parses a redis:// or rediss:// URL into explicit ioredis options.
 * Never sets `keyPrefix` because BullMQ rejects ioredis key prefixes.
 */
export function parseRedisConnectionOptions(rawUrl: string): RedisOptions {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid Redis URL: expected valid redis:// or rediss:// format.');
  }

  if ((parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') || !parsed.hostname) {
    throw new Error('Invalid Redis URL: expected redis:// or rediss:// with a hostname.');
  }

  let port = 6379;
  if (parsed.port) {
    const numPort = Number(parsed.port);
    if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
      throw new Error('Invalid Redis URL: port must be between 1 and 65535.');
    }
    port = numPort;
  }

  let db: number | undefined;
  const trimmedPath = parsed.pathname.replace(/^\/+/, '');
  if (trimmedPath.length > 0) {
    if (!/^\d+$/.test(trimmedPath)) {
      throw new Error('Invalid Redis URL: database index path must be a non-negative integer.');
    }
    db = Number(trimmedPath);
  }

  const opts: RedisOptions = {
    host: parsed.hostname,
    port,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db !== undefined ? { db } : {}),
    ...(parsed.protocol === 'rediss:' ? { tls: { rejectUnauthorized: true } } : {}),
  };

  return opts;
}

function attachSafeErrorHandler(client: Redis, role: 'producer' | 'worker', logger?: RedisLogger): void {
  client.on('error', (err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = sanitizeSingleLine(redactRedisUrl(rawMsg), 250);
    logger?.error?.(`Redis ${role} connection error: ${safeMsg}`);
  });
}

export const PRODUCER_MIN_ENQUEUE_TIMEOUT_MS = 250;
export const PRODUCER_MAX_ENQUEUE_TIMEOUT_MS = 9000;
export const PRODUCER_CONNECT_TIMEOUT_MS = 3000;
export const PRODUCER_RECONNECT_BASE_DELAY_MS = 150;
export const PRODUCER_RECONNECT_MAX_DELAY_MS = 3000;

/**
 * Fail-fast ioredis connection factory for the HTTP API / BullMQ Queue producer.
 * Disables offline command queuing and caps retries/timeouts so Redis outages map cleanly to 503.
 */
export function createRedisProducerConnection(options: {
  redisUrl: string;
  enqueueTimeoutMs?: number;
  maxConnectAttempts?: number;
  reconnectForever?: boolean;
  lazyConnect?: boolean;
  logger?: RedisLogger;
}): Redis {
  const timeoutMs = Math.max(
    PRODUCER_MIN_ENQUEUE_TIMEOUT_MS,
    Math.min(options.enqueueTimeoutMs ?? 3000, PRODUCER_MAX_ENQUEUE_TIMEOUT_MS)
  );
  const maxAttempts = options.maxConnectAttempts;
  const reconnectForever = options.reconnectForever ?? (maxAttempts === undefined);
  const baseOpts = parseRedisConnectionOptions(options.redisUrl);

  const client = new Redis({
    ...baseOpts,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: Math.min(timeoutMs, PRODUCER_CONNECT_TIMEOUT_MS),
    commandTimeout: timeoutMs,
    ...(options.lazyConnect !== undefined ? { lazyConnect: options.lazyConnect } : {}),
    retryStrategy(times: number): number | null {
      if (!reconnectForever && maxAttempts !== undefined && times > maxAttempts) {
        return null;
      }
      return Math.min(times * PRODUCER_RECONNECT_BASE_DELAY_MS, PRODUCER_RECONNECT_MAX_DELAY_MS);
    },
  });

  attachSafeErrorHandler(client, 'producer', options.logger);
  return client;
}

/**
 * Resilient ioredis connection factory for BullMQ Workers (`maxRetriesPerRequest: null`).
 * Uses no short command timeout so blocking BZPOPMIN waits are never falsely aborted.
 */
export function createRedisWorkerConnection(options: {
  redisUrl: string;
  connectTimeoutMs?: number;
  lazyConnect?: boolean;
  logger?: RedisLogger;
}): Redis {
  const baseOpts = parseRedisConnectionOptions(options.redisUrl);

  const client = new Redis({
    ...baseOpts,
    maxRetriesPerRequest: null,
    enableOfflineQueue: true,
    connectTimeout: options.connectTimeoutMs ?? 10000,
    ...(options.lazyConnect !== undefined ? { lazyConnect: options.lazyConnect } : {}),
    retryStrategy(times: number): number {
      return Math.min(1000 * Math.pow(2, Math.max(0, times - 1)), 20000);
    },
  });

  attachSafeErrorHandler(client, 'worker', options.logger);
  return client;
}

/**
 * Gracefully closes an ioredis connection with `quit()`, falling back to `disconnect()`
 * if `quit()` fails or exceeds `timeoutMs`.
 */
export async function closeRedisConnection(client: Redis, timeoutMs = 2000): Promise<void> {
  if (client.status === 'end') {
    return;
  }
  if (client.status === 'wait') {
    client.disconnect(false);
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.quit().then(() => undefined),
      new Promise<void>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Redis quit timed out.')), timeoutMs);
      }),
    ]);
  } catch {
    client.disconnect(false);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
