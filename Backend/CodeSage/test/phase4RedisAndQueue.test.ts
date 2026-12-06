import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import { UnrecoverableError, Worker } from 'bullmq';
import {
  DEFAULT_COMPLETED_JOB_MAX_COUNT,
  DEFAULT_COMPLETED_JOB_RETENTION_SEC,
  DEFAULT_ENQUEUE_TIMEOUT_MS,
  DEFAULT_FAILED_JOB_MAX_COUNT,
  DEFAULT_FAILED_JOB_RETENTION_SEC,
  DEFAULT_LOCAL_REDIS_URL,
  DEFAULT_QUEUE_NAME,
  loadAppConfig,
  loadRedisQueueConfig,
} from '../src/config';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  createRedisWorkerConnection,
  parseRedisConnectionOptions,
  redactRedisUrl,
} from '../src/redis/connection';
import {
  buildDefaultReviewJobOptions,
  buildReviewJobId,
  createReviewQueue,
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_BACKOFF_DELAY_MS,
  DEFAULT_JOB_BACKOFF_JITTER,
  enqueueReviewJob,
  QueueUnavailableError,
  REVIEW_JOB_NAME,
  REVIEW_JOB_SCHEMA_VERSION,
  ReviewJobPayload,
  ReviewJobValidationError,
  validateReviewJobPayload,
} from '../src/queue/reviewQueue';
import { verifyRedisInstance } from '../src/scripts/verifyRedis';

const VALID_SHA1 = 'a'.repeat(40);
const VALID_SHA256 = 'B'.repeat(64);

function makeValidPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
    installationId: 123456,
    repositoryOwner: 'harshs45',
    repositoryName: 'CodeSage',
    repositoryId: 1348368901,
    pullRequestNumber: 42,
    headSha: VALID_SHA1,
    deliveryId: 'deliv-abc-123',
    ...overrides,
  };
}

/**
 * Resolves the test Redis URL strictly from TEST_REDIS_URL or local default,
 * intentionally never reading process.env.REDIS_URL.
 */
function getTestRedisUrl(): string {
  const fromEnv = process.env.TEST_REDIS_URL?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_LOCAL_REDIS_URL;
}

async function probeTestRedis(redisUrl: string): Promise<boolean> {
  const client = createRedisProducerConnection({
    redisUrl,
    enqueueTimeoutMs: 800,
    maxConnectAttempts: 1,
    lazyConnect: true,
  });
  try {
    await client.connect();
    const pong = await client.ping();
    return pong.trim().toUpperCase() === 'PONG';
  } catch {
    return false;
  } finally {
    await closeRedisConnection(client, 500);
  }
}

async function getUnusedLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

test('Phase 4 Stage 1: Config keeps Phase 1-3 loadAppConfig intact while adding process-aware loadRedisQueueConfig', () => {
  // Existing Phase 1-3 startup succeeds with no REDIS_URL configured
  const appConfig = loadAppConfig({
    GITHUB_WEBHOOK_SECRET: 'sec',
    GITHUB_APP_ID: '123',
    GITHUB_PRIVATE_KEY: 'key',
    GROQ_API_KEY: 'gsk_x',
    GROQ_MODEL: 'llama',
  });
  assert.equal(appConfig.githubAppId, '123');

  // Explicit requireRedisUrl: false defaults to local WSL2 Redis URL (used by verify:redis and tests only)
  const devRedis = loadRedisQueueConfig({ NODE_ENV: 'development' }, { requireRedisUrl: false });
  assert.equal(devRedis.redisUrl, DEFAULT_LOCAL_REDIS_URL);
  assert.equal(devRedis.queueName, DEFAULT_QUEUE_NAME);
  assert.equal(devRedis.enqueueTimeoutMs, DEFAULT_ENQUEUE_TIMEOUT_MS);
  assert.equal(devRedis.completedJobRetentionSec, DEFAULT_COMPLETED_JOB_RETENTION_SEC);
  assert.equal(devRedis.completedJobMaxCount, DEFAULT_COMPLETED_JOB_MAX_COUNT);
  assert.equal(devRedis.failedJobRetentionSec, DEFAULT_FAILED_JOB_RETENTION_SEC);
  assert.equal(devRedis.failedJobMaxCount, DEFAULT_FAILED_JOB_MAX_COUNT);

  // Strict default: both production and development require REDIS_URL unless opted out
  assert.throws(() => loadRedisQueueConfig({ NODE_ENV: 'development' }), /REDIS_URL/);
  assert.throws(() => loadRedisQueueConfig({ NODE_ENV: 'production' }), /REDIS_URL/);
  assert.throws(() => loadRedisQueueConfig({}, { requireRedisUrl: true }), /REDIS_URL/);

  // Validates custom queue/retention overrides and rejects colons/invalid URLs without leaking secrets
  const custom = loadRedisQueueConfig({
    REDIS_URL: 'rediss://default:secret_pw@cache.example.com:6380/2',
    QUEUE_NAME: 'codesage-custom',
    QUEUE_PREFIX: 'cs_prefix',
    ENQUEUE_TIMEOUT_MS: '4500',
    COMPLETED_JOB_RETENTION_SEC: '1800',
    COMPLETED_JOB_MAX_COUNT: '50',
    FAILED_JOB_RETENTION_SEC: '86400',
    FAILED_JOB_MAX_COUNT: '100',
  });
  assert.equal(custom.queueName, 'codesage-custom');
  assert.equal(custom.queuePrefix, 'cs_prefix');
  assert.equal(custom.enqueueTimeoutMs, 4500);
  assert.equal(custom.completedJobRetentionSec, 1800);
  assert.equal(custom.completedJobMaxCount, 50);
  assert.equal(custom.failedJobRetentionSec, 86400);
  assert.equal(custom.failedJobMaxCount, 100);

  assert.throws(
    () => loadRedisQueueConfig({ REDIS_URL: 'http://user:secret_pw@bad.example' }),
    (err: unknown) => err instanceof Error && !err.message.includes('secret_pw')
  );
  assert.throws(
    () => loadRedisQueueConfig({ REDIS_URL: 'redis://127.0.0.1:6379', QUEUE_NAME: 'bad:name' }),
    /QUEUE_NAME/
  );
  assert.throws(
    () => loadRedisQueueConfig({ REDIS_URL: 'redis://127.0.0.1:6379', QUEUE_PREFIX: 'bad:prefix' }),
    /QUEUE_PREFIX/
  );
});

test('Phase 4 Stage 1: Password redaction, TLS parsing, and worker/producer connection options behave safely', async () => {
  assert.equal(
    redactRedisUrl('redis://default:my_secret_pw@redis.example.com:6379/1?token=abc_secret'),
    'redis://default:****@redis.example.com:6379/1?token=****'
  );
  assert.equal(
    redactRedisUrl('connect ECONNREFUSED rediss://:pw123@cache.example:6380/0 failed'),
    'connect ECONNREFUSED rediss://:****@cache.example:6380/0 failed'
  );
  assert.equal(redactRedisUrl('redis://127.0.0.1:6379'), 'redis://127.0.0.1:6379');

  const tlsOpts = parseRedisConnectionOptions('rediss://alice:s3cr3t@redis.example.com:6380/3');
  assert.equal(tlsOpts.host, 'redis.example.com');
  assert.equal(tlsOpts.port, 6380);
  assert.equal(tlsOpts.username, 'alice');
  assert.equal(tlsOpts.password, 's3cr3t');
  assert.equal(tlsOpts.db, 3);
  assert.deepEqual(tlsOpts.tls, { rejectUnauthorized: true });
  assert.equal('keyPrefix' in tlsOpts, false);

  const workerConn = createRedisWorkerConnection({
    redisUrl: 'rediss://default:pw@127.0.0.1:6380',
    lazyConnect: true,
  });
  try {
    assert.equal(workerConn.options.maxRetriesPerRequest, null);
    assert.equal(Boolean(workerConn.options.keyPrefix), false);
    assert.ok(workerConn.options.tls);
  } finally {
    await closeRedisConnection(workerConn);
  }
});

test('Phase 4 Stage 1: Review job payload validation strictly rejects missing, malformed, oversize, and unexpected extra fields', () => {
  const accepted = validateReviewJobPayload(
    makeValidPayload({ headSha: VALID_SHA256, correlationId: 'corr-1' })
  );
  assert.equal(accepted.headSha, VALID_SHA256.toLowerCase());
  assert.equal(accepted.correlationId, 'corr-1');

  const requiredFields = [
    'schemaVersion',
    'installationId',
    'repositoryOwner',
    'repositoryName',
    'repositoryId',
    'pullRequestNumber',
    'headSha',
    'deliveryId',
  ];
  for (const field of requiredFields) {
    const partial = makeValidPayload();
    delete partial[field];
    assert.throws(() => validateReviewJobPayload(partial), ReviewJobValidationError);
  }

  // Wrong types & non-positive / non-integer numeric IDs
  for (const badId of ['123', 0, -5, 1.5, NaN, Infinity]) {
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ installationId: badId })),
      ReviewJobValidationError
    );
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ repositoryId: badId })),
      ReviewJobValidationError
    );
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ pullRequestNumber: badId })),
      ReviewJobValidationError
    );
  }

  // Malformed SHA (must be 40 or 64 hex)
  for (const badSha of ['', 'abc', 'a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'g'.repeat(40)]) {
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ headSha: badSha })),
      ReviewJobValidationError
    );
  }

  // Unsafe/empty/oversize names and IDs
  for (const badName of ['', '   ', 'owner/bad', 'bad\\name', 'has space', '.', '..', 'a'.repeat(101)]) {
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ repositoryOwner: badName })),
      ReviewJobValidationError
    );
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ repositoryName: badName })),
      ReviewJobValidationError
    );
  }
  assert.throws(
    () => validateReviewJobPayload(makeValidPayload({ deliveryId: 'd'.repeat(129) })),
    ReviewJobValidationError
  );
  assert.throws(
    () => validateReviewJobPayload(makeValidPayload({ correlationId: 'c'.repeat(129) })),
    ReviewJobValidationError
  );

  // Unknown schemaVersion
  for (const badVersion of [0, 2, '1']) {
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ schemaVersion: badVersion })),
      ReviewJobValidationError
    );
  }

  // Unexpected extra fields (e.g. diff/source/secrets smuggling) must be rejected
  for (const extraKey of ['diff', 'patch', 'files', 'groqApiKey', 'githubPrivateKey']) {
    assert.throws(
      () => validateReviewJobPayload(makeValidPayload({ [extraKey]: 'smuggled' })),
      ReviewJobValidationError
    );
  }
  assert.throws(() => validateReviewJobPayload(['array']), ReviewJobValidationError);
});

test('Phase 4 Stage 1: Deterministic job IDs satisfy BullMQ restrictions and isolate identical PR/SHA across installations', () => {
  const base = {
    installationId: 1001,
    repositoryId: 90001,
    pullRequestNumber: 12,
    headSha: VALID_SHA1,
  };

  const id1 = buildReviewJobId(base);
  const id2 = buildReviewJobId({ ...base, headSha: VALID_SHA1.toUpperCase() });
  assert.equal(id1, id2);
  assert.ok(id1.startsWith('r_'));
  assert.equal(id1.includes(':'), false);
  assert.equal(/^\d+$/.test(id1), false);
  assert.equal(id1.length, 66);

  // Cross-installation isolation
  const diffInstall = buildReviewJobId({ ...base, installationId: 1002 });
  assert.notEqual(id1, diffInstall);

  // Each tuple component changes the hash
  assert.notEqual(id1, buildReviewJobId({ ...base, repositoryId: 90002 }));
  assert.notEqual(id1, buildReviewJobId({ ...base, pullRequestNumber: 13 }));
  assert.notEqual(id1, buildReviewJobId({ ...base, headSha: 'b'.repeat(40) }));

  // Invalid identifier rejection
  assert.throws(() => buildReviewJobId({ ...base, installationId: 0 }), ReviewJobValidationError);
  assert.throws(() => buildReviewJobId({ ...base, repositoryId: -1 }), ReviewJobValidationError);
  assert.throws(() => buildReviewJobId({ ...base, headSha: 'not-hex' }), ReviewJobValidationError);

  const defaultOpts = buildDefaultReviewJobOptions(
    loadRedisQueueConfig({}, { requireRedisUrl: false }),
    id1
  );
  assert.equal(defaultOpts.jobId, id1);
  assert.equal(defaultOpts.attempts, DEFAULT_JOB_ATTEMPTS);
  assert.deepEqual(defaultOpts.backoff, {
    type: 'exponential',
    delay: DEFAULT_JOB_BACKOFF_DELAY_MS,
    jitter: DEFAULT_JOB_BACKOFF_JITTER,
  });
});

test('Phase 4 Stage 1: verifyRedisInstance validates PING, BullMQ version minimum, noeviction, and blocked CONFIG', async () => {
  const okReport = await verifyRedisInstance(
    {
      ping: async () => 'PONG',
      info: async () => 'redis_version:8.0.5\n',
      config: async () => ['maxmemory-policy', 'noeviction'],
    },
    'redis://default:****@localhost:6379'
  );
  assert.equal(okReport.version, '8.0.5');
  assert.equal(okReport.maxmemoryPolicy, 'noeviction');

  await assert.rejects(
    verifyRedisInstance(
      {
        ping: async () => 'PONG',
        info: async () => 'redis_version:4.0.14\n',
        config: async () => ['maxmemory-policy', 'noeviction'],
      },
      'redis://localhost:6379'
    ),
    /minimum required version/
  );

  await assert.rejects(
    verifyRedisInstance(
      {
        ping: async () => 'PONG',
        info: async () => 'redis_version:7.2.0\n',
        config: async () => ['maxmemory-policy', 'allkeys-lru'],
      },
      'redis://localhost:6379'
    ),
    /noeviction/
  );

  await assert.rejects(
    verifyRedisInstance(
      {
        ping: async () => 'PONG',
        info: async () => 'redis_version:7.2.0\n',
        config: async () => {
          throw new Error("NOPERM this user has no permissions to run the 'config' command");
        },
      },
      'redis://localhost:6379'
    ),
    /provider dashboard/
  );
});

test('Phase 4 Stage 1: Producer fails fast within ENQUEUE_TIMEOUT_MS when Redis is unreachable and closes cleanly', async () => {
  const deadPort = await getUnusedLocalPort();
  const cfg = loadRedisQueueConfig({
    REDIS_URL: `redis://default:supersecret@${'127.0.0.1'}:${deadPort}`,
    QUEUE_NAME: `cs_failfast_${crypto.randomUUID().slice(0, 8)}`,
    ENQUEUE_TIMEOUT_MS: '600',
  });

  const loggedErrors: string[] = [];
  const handle = createReviewQueue(cfg, {
    logger: { error: (m) => loggedErrors.push(m) },
  });

  const startedAt = Date.now();
  try {
    await assert.rejects(
      enqueueReviewJob(handle, makeValidPayload()),
      (err: unknown) => {
        assert.ok(err instanceof QueueUnavailableError);
        assert.equal(err.message.includes('supersecret'), false);
        return true;
      }
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 2000, `Expected fail-fast within timeout, took ${elapsedMs}ms`);
    assert.equal(
      loggedErrors.some((line) => line.includes('supersecret')),
      false
    );
  } finally {
    await handle.close();
  }
});

test('Phase 4 Stage 1 (Redis integration): Duplicate/active/delayed/failed/completed enqueue states and clean teardown', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  const reachable = await probeTestRedis(testRedisUrl);
  if (!reachable) {
    t.skip(
      `Local test Redis unreachable at ${redactRedisUrl(testRedisUrl)} — start WSL2 Redis or set TEST_REDIS_URL to run BullMQ integration test.`
    );
    return;
  }

  const uniqueQueue = `cs_stage1_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
  const cfg = loadRedisQueueConfig({
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: uniqueQueue,
    ENQUEUE_TIMEOUT_MS: '3000',
  });

  const handle = createReviewQueue(cfg);
  await handle.queue.waitUntilReady();
  const workerConn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  let activeWorker: Worker<ReviewJobPayload> | null = null;

  try {
    // 1. No existing job -> enqueued; repeated enqueue while waiting -> duplicate
    const pWait = validateReviewJobPayload(makeValidPayload({ deliveryId: 'deliv-wait' }));
    const res1 = await enqueueReviewJob(handle, pWait);
    assert.equal(res1.outcome, 'enqueued');

    const resWaitDup = await enqueueReviewJob(handle, {
      ...pWait,
      deliveryId: 'deliv-wait-2',
    });
    assert.deepEqual(resWaitDup, {
      outcome: 'duplicate',
      jobId: res1.jobId,
      existingState: 'waiting',
    });

    // 2. Delayed job -> duplicate
    const pDelayed = validateReviewJobPayload(
      makeValidPayload({ pullRequestNumber: 43, deliveryId: 'deliv-delayed' })
    );
    const delayedId = buildReviewJobId(pDelayed);
    await handle.queue.add(REVIEW_JOB_NAME, pDelayed, {
      ...buildDefaultReviewJobOptions(cfg, delayedId),
      delay: 60000,
    });
    const resDelayedDup = await enqueueReviewJob(handle, pDelayed);
    assert.deepEqual(resDelayedDup, {
      outcome: 'duplicate',
      jobId: delayedId,
      existingState: 'delayed',
    });
    const delayedJob = await handle.queue.getJob(delayedId);
    await delayedJob?.remove();

    // 3. Active, Failed -> requeued, and Completed -> ignored_completed via real Worker
    let mode: 'hold_then_fail' | 'complete' = 'hold_then_fail';
    let enteredActive!: () => void;
    let releaseActive!: () => void;
    const activeReady = new Promise<void>((r) => {
      enteredActive = r;
    });
    const activeGate = new Promise<void>((r) => {
      releaseActive = r;
    });

    let completedDone!: () => void;
    const completedPromise = new Promise<void>((r) => {
      completedDone = r;
    });

    let failedDone!: () => void;
    const failedPromise = new Promise<void>((r) => {
      failedDone = r;
    });

    activeWorker = new Worker<ReviewJobPayload>(
      uniqueQueue,
      async () => {
        if (mode === 'hold_then_fail') {
          enteredActive();
          await activeGate;
          throw new UnrecoverableError('Simulated permanent failure for failed state test');
        }
        return { ok: true };
      },
      { connection: workerConn, concurrency: 1 }
    );
    activeWorker.on('failed', () => failedDone());
    activeWorker.on('completed', () => completedDone());

    await activeReady;
    const resActiveDup = await enqueueReviewJob(handle, pWait);
    assert.deepEqual(resActiveDup, {
      outcome: 'duplicate',
      jobId: res1.jobId,
      existingState: 'active',
    });

    releaseActive();
    await failedPromise;

    // 4. Existing job failed -> requeued and processed to completed
    mode = 'complete';
    const resRequeued = await enqueueReviewJob(handle, pWait);
    assert.deepEqual(resRequeued, {
      outcome: 'requeued',
      jobId: res1.jobId,
      existingState: 'failed',
    });
    await completedPromise;

    // 5. Existing job completed -> ignored_completed
    const resCompleted = await enqueueReviewJob(handle, {
      ...pWait,
      deliveryId: 'deliv-after-complete',
    });
    assert.deepEqual(resCompleted, {
      outcome: 'ignored_completed',
      jobId: res1.jobId,
      existingState: 'completed',
    });
  } finally {
    if (activeWorker) {
      await activeWorker.close();
    }
    await closeRedisConnection(workerConn);
    await handle.queue.obliterate({ force: true }).catch(() => {});
    await handle.close();
  }
});
