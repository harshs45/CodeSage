import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UnrecoverableError, Worker } from 'bullmq';
import { DEFAULT_LOCAL_REDIS_URL, loadRedisQueueConfig } from '../src/config';
import { closeRedisConnection, createRedisProducerConnection } from '../src/redis/connection';
import { createReviewQueue, enqueueReviewJob, REVIEW_JOB_SCHEMA_VERSION } from '../src/queue/reviewQueue';
import {
  buildPrSupersedeHash,
  clearPendingPrJob,
  readPrSupersedeHint,
} from '../src/queue/supersedeRegistry';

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

test('Phase 4 Item 2 (Redis integration): newer SHA invalidates older waiting/delayed job, out-of-order redelivery preserves completed newer job, and installations stay isolated', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  const reachable = await probeTestRedis(testRedisUrl);
  if (!reachable) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_sup_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = loadRedisQueueConfig(
    {
      REDIS_URL: testRedisUrl,
      QUEUE_NAME: queueName,
      QUEUE_PREFIX: queuePrefix,
      ENQUEUE_TIMEOUT_MS: '3000',
    },
    { requireRedisUrl: true }
  );

  const handle = createReviewQueue(config);
  await handle.queue.waitUntilReady();
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const sha3 = '3'.repeat(40);

  const base = {
    schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
    installationId: 1001,
    repositoryOwner: 'harshs45',
    repositoryName: 'CodeSage',
    repositoryId: 1348368901,
    pullRequestNumber: 77,
  };

  try {
    // 1. Enqueue sha1 (stays waiting)
    const first = await enqueueReviewJob(handle, { ...base, headSha: sha1, deliveryId: 'deliv-1' });
    assert.equal(first.outcome, 'enqueued');

    // Also enqueue sha1 under a SECOND installation for the exact same repo + PR + SHA
    const otherInstall = await enqueueReviewJob(handle, {
      ...base,
      installationId: 2002,
      headSha: sha1,
      deliveryId: 'deliv-other-install',
    });
    assert.equal(otherInstall.outcome, 'enqueued');
    assert.notEqual(otherInstall.jobId, first.jobId);
    assert.notEqual(
      buildPrSupersedeHash({ ...base, installationId: 1001 }),
      buildPrSupersedeHash({ ...base, installationId: 2002 })
    );

    // 2. Newer SHA arrives for installation 1001 -> removes waiting sha1 job, leaves 2002 intact!
    const second = await enqueueReviewJob(handle, { ...base, headSha: sha2, deliveryId: 'deliv-2' });
    assert.equal(second.outcome, 'enqueued');
    assert.deepEqual(second.supersededJobIds, [first.jobId]);

    const oldJob = await handle.queue.getJob(first.jobId);
    assert.equal(oldJob, undefined);

    const otherInstallJob = await handle.queue.getJob(otherInstall.jobId);
    assert.ok(otherInstallJob);
    assert.equal(await otherInstallJob.getState(), 'waiting');

    const hintAfterSecond = await readPrSupersedeHint(handle.connection, config, base);
    assert.ok(hintAfterSecond);
    assert.equal(hintAfterSecond.latestHeadSha, sha2);
    assert.ok(hintAfterSecond.updatedAtMs > 0);

    // 3. Complete sha2 via a temporary Worker, then simulate delayed redelivery of sha2 AND an active sha3
    const completedIds: string[] = [];
    const workerConn = handle.connection.duplicate({
      maxRetriesPerRequest: null,
      enableOfflineQueue: true,
    });
    const worker = new Worker(
      config.queueName,
      async (job) => {
        if (job.id === second.jobId) {
          completedIds.push(job.id);
          return { done: true };
        }
        throw new UnrecoverableError('skip others');
      },
      {
        connection: workerConn,
        prefix: config.queuePrefix,
      }
    );

    const deadline = Date.now() + 5000;
    while (completedIds.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await worker.close();
    await closeRedisConnection(workerConn);

    assert.equal(completedIds.includes(second.jobId), true);
    const completedSecond = await handle.queue.getJob(second.jobId);
    assert.equal(await completedSecond?.getState(), 'completed');

    // Out-of-order redelivery of completed sha2 must be ignored_completed and NOT overwrite newer sha3 hint
    const third = await enqueueReviewJob(handle, { ...base, headSha: sha3, deliveryId: 'deliv-3' });
    assert.equal(third.outcome, 'enqueued');

    const redeliverSha2 = await enqueueReviewJob(handle, { ...base, headSha: sha2, deliveryId: 'deliv-2-dup' });
    assert.equal(redeliverSha2.outcome, 'ignored_completed');

    const hintAfterDup = await readPrSupersedeHint(handle.connection, config, base);
    assert.equal(hintAfterDup?.latestHeadSha, sha3);

    // Waiting sha3 must remain queued after ignored_completed redelivery of sha2
    assert.equal(await (await handle.queue.getJob(third.jobId))?.getState(), 'waiting');

    // Clearing pending entry returns 1 then 0 cleanly
    assert.equal(await clearPendingPrJob(handle.connection, config, base, third.jobId), 1);
    assert.equal(await clearPendingPrJob(handle.connection, config, base, third.jobId), 0);
  } finally {
    const keys = await handle.connection.keys(`${queuePrefix}:*`).catch(() => []);
    if (keys.length > 0) {
      await handle.connection.del(...keys).catch(() => {});
    }
    await handle.queue.obliterate({ force: true }).catch(() => {});
    await handle.close();
  }
});
