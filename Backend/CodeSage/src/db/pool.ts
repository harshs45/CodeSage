import { Pool, PoolClient, PoolConfig, QueryResult, QueryResultRow } from 'pg';
import { DatabaseConfig } from '../config';
import { sanitizeSingleLine } from '../sanitizer';

export interface DatabaseLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

export interface QueryExecutor {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<QueryResult<R>>;
}

export class DatabaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseUnavailableError';
  }
}

export function redactDatabaseUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    return '[REDACTED_DATABASE_URL]';
  }
}

export function shouldEnableDatabaseSsl(config: DatabaseConfig): boolean {
  if (config.ssl !== undefined) {
    return config.ssl;
  }
  try {
    const parsed = new URL(config.databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    return sslMode === 'require' || sslMode === 'verify-ca' || sslMode === 'verify-full';
  } catch {
    return false;
  }
}

export function parseDatabasePoolConfig(config: DatabaseConfig): PoolConfig {
  const enableSsl = shouldEnableDatabaseSsl(config);
  return {
    connectionString: config.databaseUrl,
    max: config.poolMax,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
    ...(enableSsl ? { ssl: { rejectUnauthorized: true } } : {}),
  };
}

export function createDatabasePool(
  config: DatabaseConfig,
  logger: DatabaseLogger = console
): Pool {
  const pool = new Pool(parseDatabasePoolConfig(config));
  pool.on('error', (err) => {
    const safeMsg = sanitizeSingleLine(redactDatabaseUrl(err.message), 200);
    logger.error(`PostgreSQL pool error: ${safeMsg}`);
  });
  return pool;
}

export async function checkDatabaseHealth(
  pool: Pick<Pool, 'query'>,
  timeoutMs = 3000
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1 AS ok'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new DatabaseUnavailableError(`PostgreSQL health probe timed out after ${timeoutMs}ms.`)),
          timeoutMs
        );
        timer.unref();
      }),
    ]);
    return { ok: true, latencyMs: Math.max(0, Date.now() - startedAt) };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: sanitizeSingleLine(redactDatabaseUrl(msg), 200) };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function withDatabaseTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function closeDatabasePool(
  pool: Pick<Pool, 'end'> | undefined,
  timeoutMs = 3000
): Promise<void> {
  if (!pool) {
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pool.end(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}
