import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import { DEFAULT_LOCAL_REDIS_URL, loadRedisQueueConfig } from '../src/config';
import { createReviewQueue, enqueueReviewJob, REVIEW_JOB_SCHEMA_VERSION } from '../src/queue/reviewQueue';
import { closeRedisConnection, createRedisProducerConnection, createRedisWorkerConnection } from '../src/redis/connection';
import { RedisCheckRunStateStore } from '../src/redis/publishState';
import { inspectReviewJob } from '../src/scripts/inspectJob';
import { runWorkerPreflight } from '../src/scripts/preflight';
import {
  parseMaxmemoryPolicyResponse,
  verifyRedisInstance,
  VerifyRedisClient,
} from '../src/scripts/verifyRedis';
import {
  AppWebhookDeliverySummary,
  GitHubWebhookDeliveriesClient,
  runRecoverDeliveries,
} from '../src/scripts/recoverDeliveries';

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

async function cleanupNamespace(redisUrl: string, queuePrefix: string): Promise<void> {
  const client = createRedisProducerConnection({ redisUrl, enqueueTimeoutMs: 1500, lazyConnect: true });
  try {
    await client.connect();
    const keys = await client.keys(`${queuePrefix}:*`);
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } finally {
    await closeRedisConnection(client, 500);
  }
}

test('Phase 4 Item 8: runRecoverDeliveries filters handled failed deliveries, skips recovered GUIDs, supports dry-run & limit', async () => {
  const nowIso = new Date().toISOString();
  const page1: AppWebhookDeliverySummary[] = [
    // Recovered later by d=102 -> must be skipped
    { id: 101, guid: 'guid-recovered', delivered_at: nowIso, redelivery: false, status_code: 503, status: 'Bad Gateway', event: 'pull_request', action: 'opened' },
    { id: 102, guid: 'guid-recovered', delivered_at: nowIso, redelivery: true, status_code: 202, status: 'OK', event: 'pull_request', action: 'opened' },
    // Unhandled event -> skipped
    { id: 103, guid: 'guid-check', delivered_at: nowIso, redelivery: false, status_code: 500, status: 'Error', event: 'check_run', action: 'created' },
    // Eligible failure #1
    { id: 104, guid: 'guid-fail-1', delivered_at: nowIso, redelivery: false, status_code: null, status: 'Timeout', event: 'pull_request', action: 'synchronize' },
  ];
  const page2: AppWebhookDeliverySummary[] = [
    // Eligible failure #2 (also duplicate GUID later ignored)
    { id: 105, guid: 'guid-fail-2', delivered_at: nowIso, redelivery: false, status_code: 502, status: 'Bad Gateway', event: 'pull_request', action: 'opened' },
    { id: 106, guid: 'guid-fail-2', delivered_at: nowIso, redelivery: true, status_code: 503, status: 'Bad Gateway', event: 'pull_request', action: 'opened' },
  ];

  const redeliveredIds: number[] = [];
  const logs: string[] = [];
  const client: GitHubWebhookDeliveriesClient = {
    async listDeliveries({ cursor }) {
      if (!cursor) {
        return { deliveries: page1, nextCursor: 'page2' };
      }
      return { deliveries: page2 };
    },
    async redeliverDelivery(id) {
      redeliveredIds.push(id);
    },
  };

  // 1. Dry-run sees both failed GUIDs (104 and 105), makes zero POST requests
  const dry = await runRecoverDeliveries({
    dryRun: true,
    limit: 10,
    lookbackHours: 72,
    client,
    logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  assert.deepEqual(dry.dryRunCandidates, [104, 105]);
  assert.deepEqual(redeliveredIds, []);

  // 2. Live with limit=1 triggers ONLY first eligible failed delivery (104)
  const live = await runRecoverDeliveries({
    dryRun: false,
    limit: 1,
    lookbackHours: 72,
    client,
    logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
  });
  assert.deepEqual(live.succeededRedeliveries, [104]);
  assert.deepEqual(redeliveredIds, [104]);
});

test('Phase 4 Item 8: runWorkerPreflight reports PASS, FAIL, and SKIPPED accurately without leaking secrets', async () => {
  const secretKey = 'gsk_super_secret_should_never_appear';
  const baseEnv: NodeJS.ProcessEnv = {
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nSECRET_KEY_MATERIAL\\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: secretKey,
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'rediss://default:redis_secret_pw@cache.example.com:6380',
  };

  // All dependencies pass; RENDER_HEALTH_URL omitted -> SKIPPED
  const passReport = await runWorkerPreflight({
    env: baseEnv,
    nodeVersion: 'v24.11.1',
    checkRedis: async () => ({ version: '8.0.5', maxmemoryPolicy: 'noeviction' }),
    checkGitHubAppAuth: async () => ({ appSlug: 'codesage-dev' }),
    checkGroqReachable: async () => ({ modelPresent: true }),
  });
  assert.equal(passReport.overallPass, true);
  assert.equal(passReport.checks.find((c) => c.name === 'Render API /health')?.status, 'SKIPPED');
  assert.equal(JSON.stringify(passReport).includes(secretKey), false);
  assert.equal(JSON.stringify(passReport).includes('redis_secret_pw'), false);
  assert.equal(JSON.stringify(passReport).includes('SECRET_KEY_MATERIAL'), false);

  // Missing env skips downstream network probes and marks overallPass=false
  const failEnvReport = await runWorkerPreflight({
    env: { GROQ_API_KEY: secretKey },
    nodeVersion: 'v24.11.1',
  });
  assert.equal(failEnvReport.overallPass, false);
  assert.equal(failEnvReport.checks.find((c) => c.name === 'Worker environment')?.status, 'FAIL');
  assert.equal(failEnvReport.checks.find((c) => c.name === 'Redis & noeviction')?.status, 'SKIPPED');
  assert.equal(JSON.stringify(failEnvReport).includes(secretKey), false);
});

test('Phase 4 Item 8 (Redis integration): inspectReviewJob reports sanitized state by deliveryId or jobId without content', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_ins_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const cfg = loadRedisQueueConfig({
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const handle = createReviewQueue(cfg);
  await handle.queue.waitUntilReady();
  const conn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const stateStore = new RedisCheckRunStateStore(conn, cfg);

  try {
    const enq = await enqueueReviewJob(handle, {
      schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
      installationId: 1001,
      repositoryOwner: 'harshs45',
      repositoryName: 'CodeSage',
      repositoryId: 1348368901,
      pullRequestNumber: 33,
      headSha: 'c'.repeat(40),
      deliveryId: 'deliv-inspect-33',
    });

    await stateStore.register({
      checkRunId: 4444,
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      repositoryId: 1348368901,
      pullNumber: 33,
      headSha: 'c'.repeat(40),
      deliveryId: 'deliv-inspect-33',
      jobId: enq.jobId,
    });

    const byDelivery = await inspectReviewJob({
      queue: handle.queue,
      stateStore,
      query: 'deliv-inspect-33',
    });
    assert.equal(byDelivery.found, true);
    assert.equal(byDelivery.jobId, enq.jobId);
    assert.equal(byDelivery.state, 'waiting');
    assert.equal(byDelivery.storedCheckRunId, 4444);
    assert.equal(byDelivery.failureClass, 'NONE');

    const byJobId = await inspectReviewJob({
      queue: handle.queue,
      stateStore,
      query: enq.jobId,
    });
    assert.equal(byJobId.found, true);
    assert.equal(byJobId.deliveryId, 'deliv-inspect-33');

    const missing = await inspectReviewJob({
      queue: handle.queue,
      stateStore,
      query: 'nonexistent-delivery-id',
    });
    assert.equal(missing.found, false);
    assert.equal(typeof new UnrecoverableError('x').message, 'string');
  } finally {
    await handle.queue.obliterate({ force: true }).catch(() => {});
    await handle.close();
    await closeRedisConnection(conn, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 verifyRedis: handles populated, empty (Upstash), unsafe, and malformed CONFIG GET responses', async () => {
  // 1. Populated safe responses (array & object)
  assert.equal(parseMaxmemoryPolicyResponse(['maxmemory-policy', 'noeviction']), 'noeviction');
  assert.equal(parseMaxmemoryPolicyResponse({ 'maxmemory-policy': 'noeviction' }), 'noeviction');

  const warningsPopulated: string[] = [];
  const populatedClient: VerifyRedisClient = {
    ping: async () => 'PONG',
    info: async () => 'redis_version:8.0.5\n',
    config: async () => ['maxmemory-policy', 'noeviction'],
  };
  const populatedReport = await verifyRedisInstance(populatedClient, 'rediss://****@example.test:6379', {
    log: () => {},
    warn: (m) => warningsPopulated.push(m),
  });
  assert.equal(populatedReport.maxmemoryPolicy, 'noeviction');
  assert.equal(populatedReport.maxmemoryPolicyVerified, true);
  assert.deepEqual(warningsPopulated, []);

  // 2. Empty responses (e.g., Upstash returns []) pass with unverified status + clear warning (never assume noeviction)
  assert.equal(parseMaxmemoryPolicyResponse([]), null);
  assert.equal(parseMaxmemoryPolicyResponse({}), null);

  for (const emptyResp of [[], {}]) {
    const emptyWarnings: string[] = [];
    const emptyClient: VerifyRedisClient = {
      ping: async () => 'PONG',
      info: async () => 'redis_version:8.4.0\n',
      config: async () => emptyResp,
    };
    const emptyReport = await verifyRedisInstance(emptyClient, 'rediss://****@example.test:6379', {
      log: () => {},
      warn: (m) => emptyWarnings.push(m),
    });
    assert.equal(emptyReport.maxmemoryPolicy, null);
    assert.equal(emptyReport.maxmemoryPolicyVerified, false);
    assert.equal(emptyWarnings.length, 1);
    assert.match(emptyWarnings[0], /could not be verified/i);
    assert.match(emptyWarnings[0], /dashboard/i);
    assert.equal(emptyReport.warnings.length, 1);
  }

  // 3. Explicit unsafe eviction policy still fails strictly
  for (const unsafeResp of [['maxmemory-policy', 'allkeys-lru'], { 'maxmemory-policy': 'volatile-lru' }]) {
    const unsafeClient: VerifyRedisClient = {
      ping: async () => 'PONG',
      info: async () => 'redis_version:8.0.5\n',
      config: async () => unsafeResp,
    };
    await assert.rejects(
      () => verifyRedisInstance(unsafeClient, 'rediss://****@example.test:6379', { log: () => {} }),
      /BullMQ requires "noeviction"/
    );
  }

  // 4. Malformed responses fail cleanly
  for (const badResp of [
    null,
    'noeviction',
    123,
    ['only-one'],
    ['other-key', 'noeviction'],
    { otherKey: 'noeviction' },
    ['maxmemory-policy', ''],
  ]) {
    assert.throws(
      () => parseMaxmemoryPolicyResponse(badResp),
      /Unexpected response from CONFIG GET maxmemory-policy/
    );
  }
});

test('Phase 4 Item 8: runWorkerPreflight surfaces unverified policy warning cleanly without leaking secrets', async () => {
  const report = await runWorkerPreflight({
    env: {
      GITHUB_APP_ID: '12345',
      GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\nSECRET_MATERIAL\n-----END RSA PRIVATE KEY-----',
      GROQ_API_KEY: 'gsk_secret_value',
      GROQ_MODEL: 'openai/gpt-oss-120b',
      REDIS_URL: 'rediss://default:secret_pw@cache.example.test:6379',
    },
    nodeVersion: 'v24.11.1',
    checkRedis: async () => ({
      version: '8.4.0',
      maxmemoryPolicy: null,
      maxmemoryPolicyVerified: false,
    }),
    checkGitHubAppAuth: async () => ({ appSlug: 'codesage-dev' }),
    checkGroqReachable: async () => ({ modelPresent: true }),
  });

  assert.equal(report.overallPass, true);
  const redisCheck = report.checks.find((c) => c.name === 'Redis & noeviction');
  assert.ok(redisCheck);
  assert.equal(redisCheck.status, 'PASS');
  assert.match(redisCheck.detail, /policy=unverified/);
  assert.match(redisCheck.detail, /dashboard/i);
  assert.equal(redisCheck.detail.includes('policy=noeviction'), false);
  assert.equal(JSON.stringify(report).includes('secret_pw'), false);
});
