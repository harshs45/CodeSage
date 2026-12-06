import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { DEFAULT_LOCAL_REDIS_URL, loadRedisQueueConfig } from '../src/config';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  createRedisWorkerConnection,
} from '../src/redis/connection';
import { RedisGroqAccountBudget } from '../src/redis/groqBudget';
import { RedisModelConcurrencyLimiter } from '../src/redis/modelSemaphore';
import { executeBatchWithRetry, GroqCompletionClient } from '../src/reviewer/baseReviewer';
import { ReviewBudgetTracker } from '../src/reviewer/budgetPlanner';
import { buildQueueKeyNamespace } from '../src/queue/supersedeRegistry';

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

test('Phase 4 Item 3a (Redis integration): BullMQ global concurrency limit serializes active PR review jobs across workers', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_jc_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = loadRedisQueueConfig({
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const qConn = createRedisProducerConnection({ redisUrl: testRedisUrl, enqueueTimeoutMs: 2000 });
  const w1Conn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const w2Conn = createRedisWorkerConnection({ redisUrl: testRedisUrl });

  const queue = new Queue(queueName, { connection: qConn, prefix: queuePrefix });
  let currentActive = 0;
  let maxObservedActive = 0;
  let completed = 0;

  const handler = async () => {
    currentActive++;
    if (currentActive > maxObservedActive) {
      maxObservedActive = currentActive;
    }
    await new Promise((r) => setTimeout(r, 80));
    currentActive--;
    completed++;
    return { ok: true };
  };

  let worker1: Worker | undefined;
  let worker2: Worker | undefined;
  try {
    await queue.setGlobalConcurrency(1);
    worker1 = new Worker(queueName, handler, { connection: w1Conn, prefix: queuePrefix, concurrency: 1 });
    worker2 = new Worker(queueName, handler, { connection: w2Conn, prefix: queuePrefix, concurrency: 1 });

    await queue.add('j', { n: 1 }, { jobId: 'job-a' });
    await queue.add('j', { n: 2 }, { jobId: 'job-b' });
    await queue.add('j', { n: 3 }, { jobId: 'job-c' });

    const deadline = Date.now() + 5000;
    while (completed < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
    }

    assert.equal(completed, 3);
    assert.equal(maxObservedActive, 1);
  } finally {
    await worker1?.close().catch(() => {});
    await worker2?.close().catch(() => {});
    await queue.obliterate({ force: true }).catch(() => {});
    await queue.close().catch(() => {});
    await closeRedisConnection(w1Conn, 500);
    await closeRedisConnection(w2Conn, 500);
    await closeRedisConnection(qConn, 500);
    await cleanupNamespace(testRedisUrl, config.queuePrefix!);
  }
});

test('Phase 4 Item 3b (Redis integration): Distributed semaphore caps calls <= 2, expires paused leases, prevents duplicate/stale release, and aborts on renewal failure', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_sem_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const cfg = loadRedisQueueConfig({
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const connA = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const connB = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const connC = createRedisWorkerConnection({ redisUrl: testRedisUrl });

  try {
    // 1. Multiple worker instances never exceed 2 concurrent calls under burst contention
    const limA = new RedisModelConcurrencyLimiter(connA, cfg, 2, {
      leaseTtlMs: 2000,
      pollIntervalMs: 15,
      pollJitterMs: 10,
    });
    const limB = new RedisModelConcurrencyLimiter(connB, cfg, 2, {
      leaseTtlMs: 2000,
      pollIntervalMs: 15,
      pollJitterMs: 10,
    });
    const limC = new RedisModelConcurrencyLimiter(connC, cfg, 2, {
      leaseTtlMs: 2000,
      pollIntervalMs: 15,
      pollJitterMs: 10,
    });

    let active = 0;
    let peak = 0;
    const workers = [limA, limB, limC];
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        workers[idx % 3].runWithLimit(async () => {
          active++;
          if (active > peak) peak = active;
          await new Promise((r) => setTimeout(r, 45));
          active--;
          return idx;
        })
      )
    );
    assert.equal(peak, 2);
    assert.equal(await limA.getLiveActiveCount(), 0);

    // 2. Lease expiry on simulated worker pause, monotonic fencing, and stale/duplicate release safety
    const pausedLim = new RedisModelConcurrencyLimiter(connA, cfg, 2, {
      leaseTtlMs: 120,
      autoRenew: false,
      pollIntervalMs: 15,
      pollJitterMs: 5,
    });
    const liveLimB = new RedisModelConcurrencyLimiter(connB, cfg, 2, {
      leaseTtlMs: 2000,
      pollIntervalMs: 15,
      pollJitterMs: 5,
    });
    const liveLimC = new RedisModelConcurrencyLimiter(connC, cfg, 2, {
      leaseTtlMs: 2000,
      pollIntervalMs: 15,
      pollJitterMs: 5,
    });

    const p1 = await pausedLim.acquire();
    const p2 = await liveLimB.acquire();
    assert.ok(p2.fence > p1.fence);
    assert.equal(await liveLimB.getLiveActiveCount(), 2);

    // Simulate worker A pausing past its 120ms lease expiry
    await new Promise((r) => setTimeout(r, 180));

    // Worker C can now reclaim expired slot 1 while Worker B still holds slot 2 (renewed)
    const p3 = await liveLimC.acquire();
    assert.ok(p3.fence > p2.fence);
    assert.equal(await liveLimC.getLiveActiveCount(), 2);

    // Stale Worker A wakes up and attempts renew + release: both must return false and NOT affect B or C
    assert.equal(await p1.renew(), false);
    assert.equal(p1.leaseSignal.aborted, true);
    assert.equal(await p1.release(), false);
    assert.equal(await liveLimC.getLiveActiveCount(), 2);

    // Duplicate release by valid holder returns true once then false
    assert.equal(await p2.release(), true);
    assert.equal(await p2.release(), false);
    assert.equal(await p3.release(), true);
    assert.equal(await liveLimC.getLiveActiveCount(), 0);

    // 3. Lease renewal failure during an active call aborts the in-flight AbortSignal immediately
    const renewalLim = new RedisModelConcurrencyLimiter(connA, cfg, 2, {
      leaseTtlMs: 120,
      renewIntervalMs: 40,
      autoRenew: true,
    });
    const ns = buildQueueKeyNamespace(cfg);
    let abortedByLeaseLoss = false;
    await assert.rejects(
      () =>
        renewalLim.runWithLimit(async (leaseSignal) => {
          assert.ok(leaseSignal);
          assert.equal(leaseSignal.aborted, false);
          // Simulate Redis slot eviction / expiry before next renewal tick
          await connB.del(`${ns}:semaphore:slots`);
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              abortedByLeaseLoss = true;
              const err = new Error('aborted by lease loss');
              err.name = 'AbortError';
              reject(err);
            };
            leaseSignal.addEventListener('abort', onAbort, { once: true });
            setTimeout(() => resolve(), 500);
          });
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError'
    );
    assert.equal(abortedByLeaseLoss, true);
  } finally {
    await closeRedisConnection(connA, 500);
    await closeRedisConnection(connB, 500);
    await closeRedisConnection(connC, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 Item 3c (Redis integration): Shared Groq TPM budget, reconciliation, cancel safety, and 429 cooldown propagate across workers', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_bud_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const cfg = loadRedisQueueConfig({
    REDIS_URL: testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const connA = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const connB = createRedisWorkerConnection({ redisUrl: testRedisUrl });

  try {
    const budgetA = new RedisGroqAccountBudget(connA, cfg, {
      tpmLimit: 1000,
      rpmLimit: 20,
      reservationTtlMs: 5000,
    });
    const budgetB = new RedisGroqAccountBudget(connB, cfg, {
      tpmLimit: 1000,
      rpmLimit: 20,
      reservationTtlMs: 5000,
    });

    // 1. Worker A reserves 300 prompt + up to 500 completion = 800 tokens (200 remaining in 1000 TPM)
    const rA = await budgetA.reserveForCall({
      estimatedPromptTokens: 300,
      desiredCompletionTokens: 500,
      minCompletionTokens: 100,
      deadlineAt: Date.now() + 2000,
    });
    assert.ok(rA);
    assert.equal(rA.committedCompletionTokens, 500);

    // Worker B wants 100 prompt + desired 400 completion (min 50) -> bounded down cleanly to 100 completion!
    const rB = await budgetB.reserveForCall({
      estimatedPromptTokens: 100,
      desiredCompletionTokens: 400,
      minCompletionTokens: 50,
      deadlineAt: Date.now() + 2000,
    });
    assert.ok(rB);
    assert.equal(rB.committedCompletionTokens, 100);

    const snapDuring = await budgetA.getUsageSnapshot();
    assert.equal(snapDuring.inFlightTokens, 1000);
    assert.equal(snapDuring.inFlightRequests, 2);

    // A third reservation with tight deadline cannot exceed the 1000 TPM cap
    const rBlocked = await budgetB.reserveForCall({
      estimatedPromptTokens: 50,
      desiredCompletionTokens: 100,
      minCompletionTokens: 50,
      deadlineAt: Date.now() + 100,
    });
    assert.equal(rBlocked, null);

    // Worker B cannot accidentally release or settle Worker A's reservation
    assert.equal(await budgetB.releaseReservation(rA.reservationId), false);
    assert.equal(await budgetB.settleReservation(rA.reservationId, 10, 10), false);
    assert.equal((await budgetA.getUsageSnapshot()).inFlightTokens, 1000);

    // 2. Reconciliation with actual lower usage (A only spent 300+100=400 instead of 800) frees headroom immediately!
    assert.equal(await budgetA.settleReservation(rA.reservationId, 300, 100), true);
    assert.equal(await budgetA.settleReservation(rA.reservationId, 300, 100), false); // idempotent
    const snapAfterSettle = await budgetA.getUsageSnapshot();
    assert.equal(snapAfterSettle.usedTokens, 400);
    assert.equal(snapAfterSettle.inFlightTokens, 200);

    // Now Worker B can reserve the freed 400 tokens
    const rB2 = await budgetB.reserveForCall({
      estimatedPromptTokens: 100,
      desiredCompletionTokens: 300,
      minCompletionTokens: 50,
      deadlineAt: Date.now() + 1000,
    });
    assert.ok(rB2);
    assert.equal(rB2.committedCompletionTokens, 300);

    // Cancel / release leaves no leaked reservation
    assert.equal(await budgetB.releaseReservation(rB2.reservationId), true);
    assert.equal(await budgetB.releaseReservation(rB.reservationId), true);
    const snapClean = await budgetB.getUsageSnapshot();
    assert.equal(snapClean.inFlightTokens, 0);
    assert.equal(snapClean.inFlightRequests, 0);

    // 3. Shared 429 cooldown notified by Worker A propagates to Worker B and aborts/releases via executeBatchWithRetry
    const limA = new RedisModelConcurrencyLimiter(connA, cfg, 2, { pollIntervalMs: 15, pollJitterMs: 5 });
    const limB = new RedisModelConcurrencyLimiter(connB, cfg, 2, { pollIntervalMs: 15, pollJitterMs: 5 });
    await limA.notifyRateLimit(250, 'security');

    const cooldownSeenByB = await limB.getCooldownRemainingMs();
    assert.ok(cooldownSeenByB > 50 && cooldownSeenByB <= 250);

    const tStart = Date.now();
    const rAfterCooldown = await budgetB.reserveForCall({
      estimatedPromptTokens: 50,
      desiredCompletionTokens: 100,
      minCompletionTokens: 50,
      deadlineAt: Date.now() + 2000,
    });
    assert.ok(rAfterCooldown);
    assert.ok(Date.now() - tStart >= cooldownSeenByB - 30);
    await budgetB.releaseReservation(rAfterCooldown.reservationId);

    // 4. executeBatchWithRetry with abort signal leaves zero leaked account reservations
    const controller = new AbortController();
    const budgetTracker = new ReviewBudgetTracker({
      tokenCap: 10000,
      pricing: { inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 },
    });
    const abortingClient: GroqCompletionClient = {
      async createChatCompletion(_params, { signal }) {
        controller.abort();
        if (signal?.aborted) {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          throw e;
        }
        return { content: '{"findings":[]}', finishReason: 'stop', usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } };
      },
    };
    const outcome = await executeBatchWithRetry({
      batch: {
        files: [
          {
            filename: 'a.ts',
            status: 'modified',
            tier: 2,
            annotatedPatch: 'L1: +const x = 1;',
            addedLines: new Set([1]),
            truncated: false,
          },
        ],
        estimatedPromptChars: 17,
      },
      systemPrompt: 'sys',
      config: {
        model: 'openai/gpt-oss-120b',
        useJsonMode: true,
        maxModelOutputTokens: 200,
        requestTimeoutMs: 5000,
        reviewDeadlineMs: 5000,
      },
      client: abortingClient,
      limiter: limA,
      budgetTracker,
      accountBudget: budgetA,
      deadlineAt: Date.now() + 5000,
      maxAttempts: 2,
      nowFn: () => Date.now(),
      sleepFn: (ms) => new Promise((r) => setTimeout(r, ms)),
      randomFn: () => 0.5,
      signal: controller.signal,
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.kind, 'aborted');
    const snapFinal = await budgetA.getUsageSnapshot();
    assert.equal(snapFinal.inFlightTokens, 0);
    assert.equal(snapFinal.inFlightRequests, 0);
  } finally {
    await closeRedisConnection(connA, 500);
    await closeRedisConnection(connB, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});
