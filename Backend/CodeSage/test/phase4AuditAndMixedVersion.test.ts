import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/app';
import { DEFAULT_LOCAL_REDIS_URL, loadApiConfig, loadWorkerConfig } from '../src/config';
import { GitHubChecksClient, RemoteCheckRun } from '../src/github';
import { createReviewQueue, REVIEW_JOB_SCHEMA_VERSION } from '../src/queue/reviewQueue';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  createRedisWorkerConnection,
} from '../src/redis/connection';
import { RedisGroqAccountBudget } from '../src/redis/groqBudget';
import { RedisModelConcurrencyLimiter } from '../src/redis/modelSemaphore';
import { createReviewWorkerRuntime } from '../src/worker';
import { buildPullRequestPayload, sendSignedWebhook } from './helpers/replay';
import http from 'node:http';
import { AddressInfo } from 'node:net';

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

test('Phase 4 Item 9 (Redis integration): Redis content audit confirms zero source, diffs, findings, or secrets stored in any Redis key', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_aud_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const apiSecret = 'AUDIT_WEBHOOK_SECRET_999';
  const groqKeyMarker = 'gsk_AUDIT_GROQ_SECRET_MARKER_888';
  const privateKeyMarker = 'AUDIT_PRIVATE_KEY_MATERIAL_777';
  const diffMarker = 'AUDIT_SOURCE_CODE_DIFF_MARKER_666';
  const findingMarker = 'AUDIT_FINDING_EXPLANATION_MARKER_555';

  const apiConfig = loadApiConfig({
    GITHUB_WEBHOOK_SECRET: apiSecret,
    GITHUB_APP_ID: '4737427',
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const workerConfig = loadWorkerConfig({
    GITHUB_APP_ID: '4737427',
    GITHUB_PRIVATE_KEY: `-----BEGIN RSA PRIVATE KEY-----\n${privateKeyMarker}\n-----END RSA PRIVATE KEY-----`,
    GROQ_API_KEY: groqKeyMarker,
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
    WORKER_DRAIN_DELAY_SEC: '1',
  });

  const queueHandle = createReviewQueue(apiConfig.redis);
  await queueHandle.queue.waitUntilReady();
  const codeSageApp = createApp({ config: apiConfig, queueHandle, logger: { log: () => {}, error: () => {} } });
  const server = http.createServer(codeSageApp.app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const runs: RemoteCheckRun[] = [];
  const checksClient: GitHubChecksClient = {
    async listCheckRunsForRef() {
      return runs;
    },
    async createCheckRun(params) {
      runs.push({ id: 901, name: params.name, status: params.status, conclusion: null, appId: 4737427, title: null, annotationCount: 0 });
      return { id: 901 };
    },
    async updateCheckRun() {},
    async listCheckRunAnnotations() {
      return [];
    },
  };

  const runtime = await createReviewWorkerRuntime({
    config: workerConfig,
    enableReconcilerScheduler: false,
    prClient: {
      async fetchPullRequestData() {
        return {
          status: 'ok',
          headSha: 'e'.repeat(40),
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          title: 'PR title with secret diff marker',
          files: [
            {
              filename: 'src/audit.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: `@@ -1,1 +1,2 @@\n const a = 1;\n+const s = "${diffMarker}";`,
            },
          ],
          hitFileListingCap: false,
        };
      },
      async getPullRequestHead() {
        return { headSha: 'e'.repeat(40), state: 'open', merged: false };
      },
    },
    checksClient,
    groqClient: {
      async createChatCompletion() {
        return {
          content: JSON.stringify({
            findings: [
              {
                filename: 'src/audit.ts',
                line: 2,
                severity: 'high',
                category: 'security',
                confidence: 'high',
                message: findingMarker,
                suggestion: 'Remove literal secret',
              },
            ],
          }),
          finishReason: 'stop',
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  const inspector = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  try {
    const res = await sendSignedWebhook({
      baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 71, headSha: 'e'.repeat(40) })),
      secret: apiSecret,
      event: 'pull_request',
      deliveryId: 'deliv-audit-1',
    });
    assert.equal(res.status, 202);
    const jobId = (res.body as { jobId: string }).jobId;

    const deadline = Date.now() + 8000;
    let state = await (await queueHandle.queue.getJob(jobId))?.getState();
    while (state !== 'completed' && state !== 'failed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      state = await (await queueHandle.queue.getJob(jobId))?.getState();
    }
    assert.equal(state, 'completed');

    // Audit EVERY single Redis key in this queue namespace
    const keys = await inspector.keys(`${queuePrefix}:*`);
    assert.ok(keys.length > 0);
    const dumpedValues: string[] = [];
    for (const key of keys) {
      const keyType = await inspector.type(key);
      if (keyType === 'string') {
        dumpedValues.push(String(await inspector.get(key)));
      } else if (keyType === 'hash') {
        dumpedValues.push(JSON.stringify(await inspector.hgetall(key)));
      } else if (keyType === 'list') {
        dumpedValues.push(JSON.stringify(await inspector.lrange(key, 0, -1)));
      } else if (keyType === 'zset') {
        dumpedValues.push(JSON.stringify(await inspector.zrange(key, '0', '-1')));
      } else if (keyType === 'set') {
        dumpedValues.push(JSON.stringify(await inspector.smembers(key)));
      }
    }

    const joined = dumpedValues.join('\n');
    for (const forbidden of [apiSecret, groqKeyMarker, privateKeyMarker, diffMarker, findingMarker]) {
      assert.equal(
        joined.includes(forbidden),
        false,
        `Forbidden secret or code marker found in Redis: ${forbidden}`
      );
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await codeSageApp.shutdown();
    await runtime.close();
    await closeRedisConnection(inspector, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 Item 9 (Redis integration): Mixed schemaVersion job fails permanently on attempt 1 without retries', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_mix_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const workerConfig = loadWorkerConfig({
    GITHUB_APP_ID: '4737427',
    GITHUB_PRIVATE_KEY: 'key',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
    WORKER_DRAIN_DELAY_SEC: '1',
  });

  const runtime = await createReviewWorkerRuntime({
    config: workerConfig,
    enableReconcilerScheduler: false,
    prClient: {
      async fetchPullRequestData() {
        throw new Error('Must not reach GitHub for unknown schemaVersion');
      },
    },
    checksClient: {
      async listCheckRunsForRef() { return []; },
      async createCheckRun() { return { id: 1 }; },
      async updateCheckRun() {},
      async listCheckRunAnnotations() { return []; },
    },
    groqClient: {
      async createChatCompletion() {
        throw new Error('Must not reach Groq for unknown schemaVersion');
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const job = await runtime.queue.add(
      'review-pull-request',
      {
        schemaVersion: 99,
        installationId: 1001,
        repositoryOwner: 'harshs45',
        repositoryName: 'CodeSage',
        repositoryId: 1348368901,
        pullRequestNumber: 5,
        headSha: 'a'.repeat(40),
        deliveryId: 'deliv-mixed-v99',
      } as never,
      { jobId: 'r_mixed_v99', attempts: 3 }
    );

    const deadline = Date.now() + 6000;
    let state = await (await runtime.queue.getJob(job.id!))?.getState();
    while (state !== 'failed' && state !== 'completed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
      state = await (await runtime.queue.getJob(job.id!))?.getState();
    }

    const failedJob = await runtime.queue.getJob(job.id!);
    assert.equal(state, 'failed');
    assert.equal(failedJob?.attemptsMade, 1);
    assert.match(failedJob?.failedReason ?? '', /schemaVersion/i);
    assert.equal(REVIEW_JOB_SCHEMA_VERSION, 1);
  } finally {
    await runtime.queue.obliterate({ force: true }).catch(() => {});
    await runtime.close();
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 Item 9 (Redis integration): Contention across multi-worker limiters enforces <= 2 concurrency and TPM ceiling', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_cnt_${crypto.randomBytes(4).toString('hex')}`;
  const cfg = { queueName: `q_${crypto.randomBytes(4).toString('hex')}`, queuePrefix };
  const conn1 = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const conn2 = createRedisWorkerConnection({ redisUrl: testRedisUrl });

  try {
    const lim1 = new RedisModelConcurrencyLimiter(conn1, cfg, 2, { pollIntervalMs: 10, pollJitterMs: 5 });
    const lim2 = new RedisModelConcurrencyLimiter(conn2, cfg, 2, { pollIntervalMs: 10, pollJitterMs: 5 });
    const bud1 = new RedisGroqAccountBudget(conn1, cfg, { tpmLimit: 600, rpmLimit: 20 });
    const bud2 = new RedisGroqAccountBudget(conn2, cfg, { tpmLimit: 600, rpmLimit: 20 });

    let active = 0;
    let peak = 0;
    let maxWindowTokensSeen = 0;

    await Promise.all(
      Array.from({ length: 6 }, async (_, idx) => {
        const lim = idx % 2 === 0 ? lim1 : lim2;
        const bud = idx % 2 === 0 ? bud1 : bud2;
        const res = await bud.reserveForCall({
          estimatedPromptTokens: 100,
          desiredCompletionTokens: 100,
          minCompletionTokens: 50,
          deadlineAt: Date.now() + 3000,
        });
        if (!res) return;
        try {
          await lim.runWithLimit(async () => {
            active++;
            if (active > peak) peak = active;
            const snap = await bud.getUsageSnapshot();
            maxWindowTokensSeen = Math.max(maxWindowTokensSeen, snap.usedTokens + snap.inFlightTokens);
            await new Promise((r) => setTimeout(r, 35));
            active--;
          });
          await bud.settleReservation(res.reservationId, 100, 80);
        } catch {
          await bud.releaseReservation(res.reservationId);
        }
      })
    );

    assert.equal(peak <= 2, true);
    assert.equal(maxWindowTokensSeen <= 600, true);
  } finally {
    await closeRedisConnection(conn1, 500);
    await closeRedisConnection(conn2, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});
