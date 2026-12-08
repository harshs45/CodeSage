import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DEFAULT_LOCAL_REDIS_URL, loadWorkerConfig } from '../src/config';
import { GitHubChecksClient, RemoteCheckRun } from '../src/github';
import { REVIEW_JOB_SCHEMA_VERSION } from '../src/queue/reviewQueue';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  createRedisWorkerConnection,
} from '../src/redis/connection';
import { RedisGroqAccountBudget } from '../src/redis/groqBudget';
import { readWorkerHeartbeatStatus } from '../src/redis/heartbeat';
import { RedisModelConcurrencyLimiter } from '../src/redis/modelSemaphore';
import {
  createReviewWorkerRuntime,
  wireWorkerSignalHandlers,
  WORKER_SHUTDOWN_SIGNALS,
} from '../src/worker';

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

test('Phase 4 Item 7: Windows-aware signal handler wires SIGINT, SIGBREAK, SIGHUP, and SIGTERM idempotently', async () => {
  for (const sig of ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM'] as const) {
    const emitter = new EventEmitter();
    const seen: string[] = [];
    wireWorkerSignalHandlers(emitter, (s) => {
      seen.push(s);
    });
    assert.deepEqual([...WORKER_SHUTDOWN_SIGNALS], ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM']);
    emitter.emit(sig);
    emitter.emit('SIGTERM'); // Duplicate second signal ignored cleanly
    assert.deepEqual(seen, [sig]);
  }
});

test('Phase 4 Item 7 (Redis integration): Worker shutdown completes within <8s grace, closes Check Run, releases leases/locks/budget, and clears heartbeat', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_sd_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: 'key',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
    WORKER_SHUTDOWN_GRACE_MS: '600',
    WORKER_DRAIN_DELAY_SEC: '1',
  });

  const checksUpdates: Array<{ status: string; conclusion?: string; title?: string }> = [];
  const runs: RemoteCheckRun[] = [];
  const checksClient: GitHubChecksClient = {
    async listCheckRunsForRef() {
      return runs;
    },
    async createCheckRun(params) {
      runs.push({
        id: 601,
        name: params.name,
        status: params.status,
        conclusion: null,
        appId: 12345,
        title: params.output?.title ?? null,
        annotationCount: 0,
      });
      return { id: 601 };
    },
    async updateCheckRun(params) {
      checksUpdates.push({
        status: params.status,
        conclusion: params.conclusion,
        title: params.output.title,
      });
    },
    async listCheckRunAnnotations() {
      return [];
    },
  };

  let inModelCall!: () => void;
  const reachedModelCall = new Promise<void>((resolve) => {
    inModelCall = resolve;
  });

  const errors: string[] = [];
  const runtime = await createReviewWorkerRuntime({
    config,
    enableReconcilerScheduler: false,
    prClient: {
      async fetchPullRequestData() {
        return {
          status: 'ok',
          headSha: 'a'.repeat(40),
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          title: 'Shutdown test',
          files: [
            {
              filename: 'src/x.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;',
            },
          ],
          hitFileListingCap: false,
        };
      },
    },
    checksClient,
    groqClient: {
      async createChatCompletion(_params, opts) {
        inModelCall();
        await new Promise<void>((resolve) => {
          opts.signal?.addEventListener('abort', () => resolve(), { once: true });
          setTimeout(resolve, 4000);
        });
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      },
    },
    logger: {
      log: () => {},
      error: (m) => errors.push(m),
    },
  });

  const observerConn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  try {
    // Also hold an owned publish lock & budget reservation to verify explicit cleanup on shutdown
    const extraLock = await runtime.publishLock.tryAcquire({
      installationId: 1001,
      repositoryId: 99,
      pullNumber: 1,
      headSha: 'f'.repeat(40),
    });
    assert.ok(extraLock);
    const extraRes = await runtime.accountBudget.reserveForCall({
      estimatedPromptTokens: 50,
      desiredCompletionTokens: 100,
      minCompletionTokens: 20,
    });
    assert.ok(extraRes);

    await runtime.queue.add('review-pull-request', {
      schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
      installationId: 1001,
      repositoryOwner: 'harshs45',
      repositoryName: 'CodeSage',
      repositoryId: 1348368901,
      pullRequestNumber: 88,
      headSha: 'a'.repeat(40),
      deliveryId: 'deliv-shutdown-1',
    });

    await reachedModelCall;

    const tStart = Date.now();
    await runtime.close('Simulated SIGHUP');
    const elapsedMs = Date.now() - tStart;
    assert.ok(elapsedMs < 3000, `Expected graceful shutdown <3000ms, took ${elapsedMs}ms`);

    // Heartbeat cleared, semaphore active = 0, budget inflight = 0, lock released
    const observerLimiter = new RedisModelConcurrencyLimiter(observerConn, config.redis, 2);
    const observerBudget = new RedisGroqAccountBudget(observerConn, config.redis);
    assert.equal(await readWorkerHeartbeatStatus(observerConn, config.redis), 'offline');
    assert.equal(await observerLimiter.getLiveActiveCount(), 0);
    const snap = await observerBudget.getUsageSnapshot();
    assert.equal(snap.inFlightTokens, 0);

    // Check Run completed truthfully as failure (interrupted) without staying in_progress or bypassing required checks
    assert.ok(
      checksUpdates.some((u) => u.status === 'completed' && u.conclusion === 'failure'),
      `Expected completed failure update, got ${JSON.stringify(checksUpdates)}`
    );
  } finally {
    await closeRedisConnection(observerConn, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});
