import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import {
  buildAnnotationFingerprint,
  CheckRunPublisher,
  reconcileMissingAnnotations,
} from '../src/checks/checkRunPublisher';
import { DEFAULT_LOCAL_REDIS_URL, loadWorkerConfig, WorkerConfig } from '../src/config';
import { GitHubChecksClient, GitHubPullRequestClient, RemoteAnnotation, RemoteCheckRun } from '../src/github';
import { createReviewQueue, REVIEW_JOB_SCHEMA_VERSION } from '../src/queue/reviewQueue';
import {
  finalizeFailedOrStalledJobCheckRun,
  RECONCILER_JOB_NAME,
  RECONCILER_SCHEDULER_ID,
  registerReconcilerScheduler,
  runOrphanCheckRunReconciler,
} from '../src/reconciler';
import { closeRedisConnection, createRedisProducerConnection, createRedisWorkerConnection } from '../src/redis/connection';
import { RedisCheckRunStateStore, RedisPublishLockManager } from '../src/redis/publishState';
import { CheckAnnotationInput } from '../src/types';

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

function makeWorkerConfig(queuePrefix: string, queueName: string): WorkerConfig {
  return loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: 'key',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: getTestRedisUrl(),
    QUEUE_PREFIX: queuePrefix,
    QUEUE_NAME: queueName,
    RECONCILER_STALE_AGE_MS: '50',
    RECONCILER_INTERVAL_MS: '60000',
  });
}

function createStatefulChecksMock(initialRuns: RemoteCheckRun[] = []) {
  let nextId = 800;
  const runs = [...initialRuns];
  const storedAnnotations = new Map<number, RemoteAnnotation[]>();
  let createCalls = 0;

  const client: GitHubChecksClient = {
    async listCheckRunsForRef() {
      return runs.map((r) => ({ ...r }));
    },
    async getCheckRun(params) {
      const found = runs.find((r) => r.id === params.checkRunId);
      if (!found) {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }
      return { ...found };
    },
    async createCheckRun(params) {
      createCalls++;
      // Small delay to expose any missing concurrency lock between simultaneous publishers
      await new Promise((r) => setTimeout(r, 30));
      const id = nextId++;
      runs.push({
        id,
        name: params.name,
        status: params.status,
        conclusion: params.conclusion ?? null,
        appId: 12345,
        title: params.output?.title ?? null,
        annotationCount: 0,
      });
      storedAnnotations.set(id, []);
      return { id };
    },
    async updateCheckRun(params) {
      const target = runs.find((r) => r.id === params.checkRunId);
      if (target) {
        target.status = params.status;
        target.conclusion = params.conclusion ?? target.conclusion;
        target.title = params.output.title;
      }
      const existing = storedAnnotations.get(params.checkRunId) ?? [];
      for (const a of params.output.annotations ?? []) {
        existing.push({
          path: a.path,
          start_line: a.start_line,
          end_line: a.end_line,
          annotation_level: a.annotation_level,
          title: a.title,
          message: a.message,
        });
      }
      storedAnnotations.set(params.checkRunId, existing);
      if (target) {
        target.annotationCount = existing.length;
      }
    },
    async listCheckRunAnnotations(params) {
      return [...(storedAnnotations.get(params.checkRunId) ?? [])];
    },
  };

  return {
    client,
    runs,
    storedAnnotations,
    getCreateCalls: () => createCalls,
  };
}

test('Phase 4 Item 5: reconcileMissingAnnotations matches by fingerprint across reordered/regenerated findings and enforces 200 cap', () => {
  const annA: CheckAnnotationInput = {
    path: 'src/a.ts',
    start_line: 10,
    end_line: 10,
    annotation_level: 'failure',
    title: 'Security',
    message: 'SQL injection risk',
  };
  const annB: CheckAnnotationInput = {
    path: 'src/b.ts',
    start_line: 20,
    end_line: 22,
    annotation_level: 'warning',
    title: 'Logic',
    message: 'Null dereference',
  };
  const annC: CheckAnnotationInput = {
    path: 'src/c.ts',
    start_line: 5,
    end_line: 5,
    annotation_level: 'notice',
    title: 'Code Quality',
    message: 'Unused variable',
  };

  const altTitle: CheckAnnotationInput = { ...annA, title: 'Different title ignored cleanly' };
  assert.equal(
    buildAnnotationFingerprint(annA),
    buildAnnotationFingerprint(altTitle)
  );

  // Remote already has A and B from crashed attempt; retry regenerates reordered [B, C, A]
  const remote: RemoteAnnotation[] = [
    { path: annA.path, start_line: annA.start_line, end_line: annA.end_line, annotation_level: annA.annotation_level, title: annA.title, message: annA.message },
    { path: annB.path, start_line: annB.start_line, end_line: annB.end_line, annotation_level: annB.annotation_level, title: annB.title, message: annB.message },
  ];

  const plan = reconcileMissingAnnotations(remote, [annB, annC, annA], 200);
  assert.equal(plan.alreadyPresentCount, 2);
  assert.deepEqual(plan.toPost, [annC]);

  // Enforces total <= maxAnnotations (200) across remote + newly added
  const capped = reconcileMissingAnnotations(remote, [annB, annC, annA], 2);
  assert.deepEqual(capped.toPost, []);
});

test('Phase 4 Item 5 (Redis integration): Simultaneous publishers, crash after create, crash mid-annotations with regenerated findings, and pause beyond lock expiry', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_pub_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = makeWorkerConfig(queuePrefix, queueName);
  const conn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const stateStore = new RedisCheckRunStateStore(conn, config.redis);
  const lockA = new RedisPublishLockManager(conn, config.redis, { defaultTtlMs: 3000 });
  const lockB = new RedisPublishLockManager(conn, config.redis, { defaultTtlMs: 3000 });

  try {
    // 1. Two simultaneous publishers for the same logical review must create ONLY ONE Check Run
    const mock1 = createStatefulChecksMock();
    const pub1 = new CheckRunPublisher({
      checksClient: mock1.client,
      registry: stateStore,
      config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
    });

    const startParams = {
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      repoId: 1348368901,
      pullNumber: 55,
      headSha: 'e'.repeat(40),
      deliveryId: 'd-simul',
      isFork: false,
      reuseExistingInProgress: true,
    };

    const [s1, s2] = await Promise.all([
      pub1.prepareAndStartCheckRun({ ...startParams, publishLock: lockA }),
      pub1.prepareAndStartCheckRun({ ...startParams, publishLock: lockB }),
    ]);

    assert.equal(s1.status, 'created');
    assert.equal(s2.status, 'created');
    assert.equal(mock1.getCreateCalls(), 1);
    if (s1.status === 'created' && s2.status === 'created') {
      assert.equal(s1.checkRunId, s2.checkRunId);
      assert.equal(Boolean(s1.reused) !== Boolean(s2.reused), true);
    }

    // 2. Crash immediately after createCheckRun before Redis state or job.progress persisted:
    //    Retried job with NO stored checkRunId falls back to listCheckRunsForRef & reuses existing in_progress run
    const orphanMock = createStatefulChecksMock([
      {
        id: 910,
        name: config.checkRunName,
        status: 'in_progress',
        conclusion: null,
        appId: Number(config.githubAppId),
        title: 'Review in progress',
        annotationCount: 0,
      },
    ]);
    orphanMock.storedAnnotations.set(910, [
      { path: 'src/x.ts', start_line: 1, end_line: 1, annotation_level: 'warning', title: 'T', message: 'Existing M1' },
    ]);

    const freshStateStore = new RedisCheckRunStateStore(
      conn,
      { queueName: `${queueName}_2`, queuePrefix },
      3600
    );
    const pubCrashRecovery = new CheckRunPublisher({
      checksClient: orphanMock.client,
      registry: freshStateStore,
      config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
    });

    const recoveredStart = await pubCrashRecovery.prepareAndStartCheckRun({
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      repoId: 1348368901,
      pullNumber: 56,
      headSha: 'f'.repeat(40),
      deliveryId: 'd-recover',
      isFork: false,
      jobId: 'job_recover_1',
      reuseExistingInProgress: true,
    });
    assert.equal(recoveredStart.status, 'created');
    if (recoveredStart.status === 'created') {
      assert.equal(recoveredStart.checkRunId, 910);
      assert.equal(recoveredStart.reused, true);
    }
    assert.equal(orphanMock.getCreateCalls(), 0);

    // Crash mid-annotation publishing + regenerated reordered/different findings on retry -> posts ONLY new finding
    const completeOutcome = await pubCrashRecovery.completeCheckRun({
      checkRunId: 910,
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      deliveryId: 'd-recover',
      reconcileExistingAnnotations: true,
      output: {
        title: 'REVIEW COMPLETE: 2 findings',
        summary: 'Summary',
        text: 'Details',
        conclusion: 'neutral',
        notAnnotated: 0,
        annotations: [
          { path: 'src/y.ts', start_line: 9, end_line: 9, annotation_level: 'failure', title: 'New', message: 'New M2' },
          { path: 'src/x.ts', start_line: 1, end_line: 1, annotation_level: 'warning', title: 'T', message: 'Existing M1' },
        ],
      },
    });
    assert.equal(completeOutcome.status, 'published');
    assert.equal(completeOutcome.postedAnnotations, 2);
    assert.equal(orphanMock.storedAnnotations.get(910)?.length, 2);

    // 3. Simulated pause beyond publish lock expiry: stale holder cannot affect current lock
    const shortLock = new RedisPublishLockManager(conn, config.redis, {
      defaultTtlMs: 100,
      autoRenew: false,
    });
    const revIdentity = {
      installationId: 1001,
      repositoryId: 1348368901,
      pullNumber: 57,
      headSha: '9'.repeat(40),
    };
    const l1 = await shortLock.tryAcquire(revIdentity, 100);
    assert.ok(l1);
    await new Promise((r) => setTimeout(r, 150));

    const l2 = await lockB.tryAcquire(revIdentity, 2000);
    assert.ok(l2);
    assert.ok(l2.fence > l1.fence);
    // Stale l1 cannot renew or release l2
    assert.equal(await l1.renew(), false);
    assert.equal(l1.lockSignal.aborted, true);
    assert.equal(await l1.release(), false);
    assert.equal(await lockA.tryAcquire(revIdentity, 2000), null);
    assert.equal(await l2.release(), true);
  } finally {
    await lockA.releaseAllOwned().catch(() => {});
    await lockB.releaseAllOwned().catch(() => {});
    await closeRedisConnection(conn, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 Item 5 (Redis integration): Reconciler & stalled/exhausted finalizer complete orphan in_progress Check Runs truthfully', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_rec_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = makeWorkerConfig(queuePrefix, queueName);
  const queueHandle = createReviewQueue(config.redis);
  await queueHandle.queue.waitUntilReady();
  const stateStore = new RedisCheckRunStateStore(queueHandle.connection, config.redis);

  const mock = createStatefulChecksMock([
    {
      id: 1001,
      name: config.checkRunName,
      status: 'in_progress',
      conclusion: null,
      appId: Number(config.githubAppId),
      title: 'Review in progress',
      annotationCount: 0,
    },
    {
      id: 1002,
      name: config.checkRunName,
      status: 'in_progress',
      conclusion: null,
      appId: Number(config.githubAppId),
      title: 'Review in progress',
      annotationCount: 0,
    },
  ]);

  const publisher = new CheckRunPublisher({
    checksClient: mock.client,
    registry: stateStore,
    config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
  });

  const prClient: GitHubPullRequestClient = {
    async fetchPullRequestData() {
      return { status: 'aborted' };
    },
    async getPullRequestHead() {
      return { headSha: 'a'.repeat(40), state: 'open', merged: false };
    },
  };

  try {
    // Verify BullMQ JobScheduler registration succeeds cleanly
    await registerReconcilerScheduler(queueHandle.queue, config);
    const schedulers = await queueHandle.queue.getJobSchedulers();
    assert.ok(schedulers.some((s) => s.key === RECONCILER_SCHEDULER_ID && s.name === RECONCILER_JOB_NAME));

    // Register stale open Check Run (created 500ms ago > 50ms reconcilerStaleAgeMs)
    const oldMs = Date.now() - 500;
    await stateStore.register({
      checkRunId: 1001,
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      repositoryId: 1348368901,
      pullNumber: 12,
      headSha: 'a'.repeat(40),
      deliveryId: 'd-orphan',
      jobId: 'job_dead_1',
      checkRunName: config.checkRunName,
      createdAtMs: oldMs,
    });

    const summary = await runOrphanCheckRunReconciler({
      redis: queueHandle.connection,
      queue: queueHandle.queue,
      stateStore,
      checksClient: mock.client,
      prClient,
      publisher,
      config,
    });

    assert.equal(summary.reconciledInterrupted, 1);
    const run1001 = mock.runs.find((r) => r.id === 1001);
    assert.equal(run1001?.status, 'completed');
    assert.equal(run1001?.conclusion, 'neutral');
    assert.equal((await stateStore.listOpen()).length, 0);

    // Permanently stalled job finalizer completes Check Run 1002 truthfully
    await stateStore.register({
      checkRunId: 1002,
      installationId: 1001,
      owner: 'harshs45',
      repo: 'CodeSage',
      repositoryId: 1348368901,
      pullNumber: 13,
      headSha: 'b'.repeat(40),
      deliveryId: 'd-stalled',
      jobId: 'job_stalled_2',
      checkRunName: config.checkRunName,
    });

    const finalized = await finalizeFailedOrStalledJobCheckRun({
      job: {
        id: 'job_stalled_2',
        name: 'review-pull-request',
        data: {
          schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
          installationId: 1001,
          repositoryOwner: 'harshs45',
          repositoryName: 'CodeSage',
          repositoryId: 1348368901,
          pullRequestNumber: 13,
          headSha: 'b'.repeat(40),
          deliveryId: 'd-stalled',
        },
        attemptsMade: 1,
        opts: { attempts: 3 },
        progress: { checkRunId: 1002 },
      },
      err: new UnrecoverableError('job stalled more than allowable limit'),
      stateStore,
      publisher,
      config,
    });
    assert.equal(finalized, true);
    const run1002 = mock.runs.find((r) => r.id === 1002);
    assert.equal(run1002?.status, 'completed');
    assert.equal(run1002?.conclusion, 'neutral');
  } finally {
    await queueHandle.queue.obliterate({ force: true }).catch(() => {});
    await queueHandle.close();
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});
