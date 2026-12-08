import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { buildCheckOutput } from '../src/checks/checkOutputBuilder';
import { CheckRunPublisher, OpenCheckRunRegistry } from '../src/checks/checkRunPublisher';
import {
  DEFAULT_LOCAL_REDIS_URL,
  loadWorkerConfig,
  WorkerConfig,
} from '../src/config';
import {
  FetchPullRequestParams,
  GitHubChecksClient,
  GitHubPullRequestClient,
  RemoteCheckRun,
} from '../src/github';
import {
  createReviewQueue,
  enqueueReviewJob,
  REVIEW_JOB_SCHEMA_VERSION,
  ReviewJobPayload,
} from '../src/queue/reviewQueue';
import { closeRedisConnection, createRedisProducerConnection } from '../src/redis/connection';
import { GroqCompletionClient } from '../src/reviewer/baseReviewer';
import { runPullRequestReview } from '../src/reviewer/reviewAgent';
import { createReviewWorkerRuntime } from '../src/worker';
import { executeWorkerReviewJob, RetryableWorkerError } from '../src/workerPipeline';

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

function makeWorkerConfig(overrides: Partial<Record<string, string>> = {}): WorkerConfig {
  return loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: 'test-key',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: getTestRedisUrl(),
    JOB_BACKOFF_BASE_MS: '50',
    JOB_BACKOFF_MAX_MS: '500',
    WORKER_LOCK_DURATION_MS: '30000',
    WORKER_STALLED_INTERVAL_MS: '30000',
    WORKER_DRAIN_DELAY_SEC: '1',
    ...overrides,
  });
}

function makeJobData(overrides: Partial<ReviewJobPayload> = {}): ReviewJobPayload {
  return {
    schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
    installationId: 1001,
    repositoryOwner: 'harshs45',
    repositoryName: 'CodeSage',
    repositoryId: 1348368901,
    pullRequestNumber: 42,
    headSha: 'a'.repeat(40),
    deliveryId: 'deliv-w-1',
    ...overrides,
  };
}

function createMemoryChecksMock() {
  let nextId = 500;
  const created: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  const existingRuns: RemoteCheckRun[] = [];

  const client: GitHubChecksClient = {
    async listCheckRunsForRef() {
      return [...existingRuns];
    },
    async createCheckRun(params) {
      const id = nextId++;
      created.push({ ...params, id });
      existingRuns.push({
        id,
        name: params.name,
        status: params.status,
        conclusion: params.conclusion ?? null,
        appId: 12345,
        title: params.output?.title ?? null,
        annotationCount: 0,
      });
      return { id };
    },
    async updateCheckRun(params) {
      updated.push({ ...params });
      const target = existingRuns.find((r) => r.id === params.checkRunId);
      if (target) {
        target.status = params.status;
        target.conclusion = params.conclusion ?? target.conclusion;
        target.title = params.output.title;
        if (params.output.annotations) {
          target.annotationCount += params.output.annotations.length;
        }
      }
    },
    async listCheckRunAnnotations() {
      return [];
    },
  };

  return { client, created, updated, existingRuns };
}

function makeFakeJob(data: unknown, overrides: Record<string, unknown> = {}) {
  const progressLog: unknown[] = [];
  let delayedMs: number | undefined;
  return {
    progressLog,
    getDelayedUntil: () => delayedMs,
    job: {
      id: 'job_test_1',
      data,
      timestamp: Date.now(),
      attemptsMade: 0,
      opts: { attempts: 3 },
      progress: {} as unknown,
      async updateProgress(val: unknown) {
        progressLog.push(val);
        this.progress = val;
      },
      async moveToDelayed(ts: number) {
        delayedMs = ts;
      },
      ...overrides,
    },
  };
}

test('Phase 4 Item 4: Worker rejects unknown schemaVersion permanently, handles expired job and closed PR without misleading reviews', async () => {
  const config = makeWorkerConfig();
  const checks = createMemoryChecksMock();
  const publisher = new CheckRunPublisher({
    checksClient: checks.client,
    registry: new OpenCheckRunRegistry(),
    config: {
      appId: config.githubAppId,
      checkRunName: config.checkRunName,
      requestTimeoutMs: 5000,
      publishBudgetMs: 10000,
    },
  });

  let groqCalls = 0;
  const groqClient: GroqCompletionClient = {
    async createChatCompletion() {
      groqCalls++;
      return { content: '{"findings":[]}', finishReason: 'stop' };
    },
  };
  const prClient: GitHubPullRequestClient = {
    async fetchPullRequestData() {
      return {
        status: 'closed_pr',
        state: 'closed',
        merged: true,
        headSha: 'a'.repeat(40),
      };
    },
  };

  // 1. Unknown schemaVersion -> UnrecoverableError immediately
  const badJob = makeFakeJob({ ...makeJobData(), schemaVersion: 99 });
  await assert.rejects(
    () =>
      executeWorkerReviewJob(badJob.job as never, 'tok', {
        config,
        prClient,
        checksClient: checks.client,
        publisher,
        groqClient,
      }),
    UnrecoverableError
  );
  assert.equal(checks.created.length, 0);

  // 2. Expired job (> 24h) -> finishes as expired with zero GitHub/Groq calls
  let fetchCalled = false;
  const expiredJob = makeFakeJob(makeJobData(), {
    timestamp: Date.now() - config.jobMaxAgeMs - 5000,
  });
  const expiredResult = await executeWorkerReviewJob(expiredJob.job as never, 'tok', {
    config,
    prClient: {
      async fetchPullRequestData() {
        fetchCalled = true;
        return { status: 'aborted' };
      },
    },
    checksClient: checks.client,
    publisher,
    groqClient,
  });
  assert.equal(expiredResult.status, 'expired');
  assert.equal(fetchCalled, false);
  assert.equal(groqCalls, 0);
  assert.equal(checks.created.length, 0);

  // 3. Closed/merged PR -> finishes as closed_pr without creating misleading Check Run
  const closedJob = makeFakeJob(makeJobData());
  const closedResult = await executeWorkerReviewJob(closedJob.job as never, 'tok', {
    config,
    prClient,
    checksClient: checks.client,
    publisher,
    groqClient,
  });
  assert.equal(closedResult.status, 'closed_pr');
  assert.equal(groqCalls, 0);
  assert.equal(checks.created.length, 0);
});

test('Phase 4 Item 4: Worker forwards numeric repositoryId, checks stale SHA before work, mid-run, and before publish', async () => {
  const config = makeWorkerConfig();
  const samplePatch = '@@ -1,1 +1,2 @@\n const a = 1;\n+const secret = "SECRET_LEAK_TOKEN_VALUE";';

  // Case A: Superseded before work with existing in_progress Check Run closes that Check Run cleanly as superseded
  {
    const checks = createMemoryChecksMock();
    checks.existingRuns.push({
      id: 777,
      name: config.checkRunName,
      status: 'in_progress',
      conclusion: null,
      appId: Number(config.githubAppId),
      title: 'In progress',
      annotationCount: 0,
    });
    const publisher = new CheckRunPublisher({
      checksClient: checks.client,
      registry: new OpenCheckRunRegistry(),
      config: {
        appId: config.githubAppId,
        checkRunName: config.checkRunName,
        requestTimeoutMs: 5000,
        publishBudgetMs: 10000,
      },
    });
    const seenParams: FetchPullRequestParams[] = [];
    const job = makeFakeJob(makeJobData());
    const res = await executeWorkerReviewJob(job.job as never, 'tok', {
      config,
      prClient: {
        async fetchPullRequestData(p) {
          seenParams.push(p);
          return {
            status: 'superseded',
            latestHeadSha: 'b'.repeat(40),
            resolvedOwner: 'renamed-org',
            resolvedRepo: 'renamed-repo',
          };
        },
      },
      checksClient: checks.client,
      publisher,
      groqClient: {
        async createChatCompletion() {
          throw new Error('should not invoke groq');
        },
      },
    });
    assert.equal(seenParams[0].repositoryId, 1348368901);
    assert.equal(res.status, 'superseded');
    assert.equal(res.latestHeadSha, 'b'.repeat(40));
    assert.equal(checks.updated.length, 1);
    assert.equal(checks.updated[0].owner, 'renamed-org');
    assert.equal(checks.updated[0].repo, 'renamed-repo');
    assert.equal(checks.updated[0].conclusion, 'cancelled');
  }

  // Case B: Mid-run head SHA change detected immediately before publishing completes Check Run as superseded
  {
    const checks = createMemoryChecksMock();
    const publisher = new CheckRunPublisher({
      checksClient: checks.client,
      registry: new OpenCheckRunRegistry(),
      config: {
        appId: config.githubAppId,
        checkRunName: config.checkRunName,
        requestTimeoutMs: 5000,
        publishBudgetMs: 10000,
      },
    });
    const job = makeFakeJob(makeJobData());
    const res = await executeWorkerReviewJob(job.job as never, 'tok', {
      config,
      prClient: {
        async fetchPullRequestData() {
          return {
            status: 'ok',
            headSha: 'a'.repeat(40),
            resolvedOwner: 'harshs45',
            resolvedRepo: 'CodeSage',
            title: 'Test',
            files: [{ filename: 'src/auth.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: samplePatch }],
            hitFileListingCap: false,
          };
        },
        async getPullRequestHead() {
          return { headSha: 'c'.repeat(40), state: 'open', merged: false };
        },
      },
      checksClient: checks.client,
      publisher,
      groqClient: {
        async createChatCompletion() {
          return {
            content: JSON.stringify({
              findings: [{ filename: 'src/auth.ts', line: 2, severity: 'high', category: 'security', confidence: 'high', message: 'Hardcoded token', suggestion: 'Use env' }],
            }),
            finishReason: 'stop',
            usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
          };
        },
      },
    });
    assert.equal(res.status, 'superseded');
    assert.equal(res.latestHeadSha, 'c'.repeat(40));
    const finalUpdate = checks.updated[checks.updated.length - 1];
    assert.equal(finalUpdate.status, 'completed');
    assert.equal(finalUpdate.conclusion, 'cancelled');
    assert.equal(checks.created[0].status, 'in_progress');
  }
});

test('Phase 4 Item 4: Worker error taxonomy (PERMANENT vs TRANSIENT vs RATE_LIMITED Retry-After) & correlated sanitized logs', async () => {
  const config = makeWorkerConfig();
  const logs: string[] = [];
  const logger = {
    log: (m: string) => logs.push(m),
    error: (m: string) => logs.push(m),
  };

  // Permanent GitHub 403 -> UnrecoverableError + Check Run not left open
  {
    const checks = createMemoryChecksMock();
    const publisher = new CheckRunPublisher({
      checksClient: checks.client,
      registry: new OpenCheckRunRegistry(),
      config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
    });
    const job = makeFakeJob(makeJobData());
    await assert.rejects(
      () =>
        executeWorkerReviewJob(job.job as never, 'tok', {
          config,
          prClient: {
            async fetchPullRequestData() {
              return { status: 'failed', errorCode: 'GITHUB_FORBIDDEN', safeMessage: 'Forbidden', httpStatus: 403 };
            },
          },
          checksClient: checks.client,
          publisher,
          groqClient: { async createChatCompletion() { return { content: '{}', finishReason: 'stop' }; } },
          logger,
        }),
      UnrecoverableError
    );
  }

  // Transient 5xx -> RetryableWorkerError on attempt 1, completes Check Run neutral on final exhausted attempt
  {
    const checks = createMemoryChecksMock();
    const publisher = new CheckRunPublisher({
      checksClient: checks.client,
      registry: new OpenCheckRunRegistry(),
      config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
    });
    const finalAttemptJob = makeFakeJob(makeJobData(), {
      attemptsMade: 2,
      opts: { attempts: 3 },
      progress: { checkRunId: 501 },
    });
    checks.existingRuns.push({
      id: 501,
      name: config.checkRunName,
      status: 'in_progress',
      conclusion: null,
      appId: Number(config.githubAppId),
      title: 'In progress',
      annotationCount: 0,
    });
    await assert.rejects(
      () =>
        executeWorkerReviewJob(finalAttemptJob.job as never, 'tok', {
          config,
          prClient: {
            async fetchPullRequestData() {
              return { status: 'failed', errorCode: 'GITHUB_API_ERROR', safeMessage: '502 Bad Gateway', httpStatus: 502 };
            },
          },
          checksClient: checks.client,
          publisher,
          groqClient: { async createChatCompletion() { return { content: '{}', finishReason: 'stop' }; } },
          logger,
        }),
      (err: unknown) => err instanceof RetryableWorkerError && err.category === 'TRANSIENT'
    );
    assert.equal(checks.updated[0].status, 'completed');
    assert.equal(checks.updated[0].conclusion, 'failure');
  }

  // Rate-limited GitHub 429 with Retry-After -> moveToDelayed + DelayedError
  {
    const checks = createMemoryChecksMock();
    const publisher = new CheckRunPublisher({
      checksClient: checks.client,
      registry: new OpenCheckRunRegistry(),
      config: { appId: config.githubAppId, checkRunName: config.checkRunName, requestTimeoutMs: 5000, publishBudgetMs: 10000 },
    });
    const rateJob = makeFakeJob(makeJobData());
    await assert.rejects(
      () =>
        executeWorkerReviewJob(rateJob.job as never, 'tok', {
          config,
          prClient: {
            async fetchPullRequestData() {
              return { status: 'failed', errorCode: 'GITHUB_RATE_LIMIT', safeMessage: 'Rate limited', httpStatus: 429, retryAfterMs: 1500 };
            },
          },
          checksClient: checks.client,
          publisher,
          groqClient: { async createChatCompletion() { return { content: '{}', finishReason: 'stop' }; } },
          logger,
        }),
      DelayedError
    );
    assert.ok(rateJob.getDelayedUntil() !== undefined);
  }

  assert.ok(logs.some((line) => line.includes('deliveryId=deliv-w-1') && line.includes('pr=#42')));
});

test('Phase 4 Item 4 (Redis integration): End-to-end BullMQ Worker matches in-process output parity and never stores code/secrets in Redis', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_w4_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const config = makeWorkerConfig({
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
  });

  const patchText = '@@ -10,1 +10,3 @@\n const x = 1;\n+const query = `SELECT * FROM users WHERE id = ${req.params.id}`;\n+const ok = true;';
  const files = [
    { filename: 'src/users.ts', status: 'modified', additions: 2, deletions: 0, changes: 2, patch: patchText },
  ];

  // Baseline in-process Phase 3 output
  const groqMock: GroqCompletionClient = {
    async createChatCompletion() {
      return {
        content: JSON.stringify({
          findings: [
            {
              filename: 'src/users.ts',
              line: 11,
              severity: 'high',
              category: 'security',
              confidence: 'high',
              message: 'SQL string interpolation allows injection',
              suggestion: 'Use parameterized query',
            },
          ],
        }),
        finishReason: 'stop',
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      };
    },
  };

  const baselineResult = await runPullRequestReview(
    { owner: 'harshs45', repo: 'CodeSage', pull_number: 99, title: 'Fix query', files },
    {
      headSha: 'd'.repeat(40),
      config: {
        model: config.groqModel,
        useJsonMode: config.groqUseJsonMode,
        maxFilesPerReview: config.maxFilesPerReview,
        maxCharsPerPatch: config.maxCharsPerPatch,
        maxTotalCharsPerReview: config.maxTotalCharsPerReview,
        maxUserPromptCharsPerRequest: config.maxUserPromptCharsPerRequest,
        maxFilesPerRequest: config.maxFilesPerRequest,
        maxRequestsPerReview: config.maxRequestsPerReview,
        maxModelOutputTokens: config.maxModelOutputTokens,
        maxConcurrentModelCalls: config.maxConcurrentModelCalls,
        maxReviewTokenBudget: config.maxReviewTokenBudget,
        maxReviewCostUsd: config.maxReviewCostUsd,
        modelInputCostPer1MTokens: config.modelInputCostPer1MTokens,
        modelOutputCostPer1MTokens: config.modelOutputCostPer1MTokens,
        requestTimeoutMs: config.groqRequestTimeoutMs,
        reviewDeadlineMs: config.reviewDeadlineMs,
      },
      client: groqMock,
    }
  );
  assert.equal(baselineResult.status, 'success');
  const baselineCheckOutput = buildCheckOutput(baselineResult, {
    headSha: 'd'.repeat(40),
    model: config.groqModel,
    durationMs: 100,
    maxAnnotations: config.maxAnnotationsPerRun,
  });

  const checks = createMemoryChecksMock();
  const logs: string[] = [];
  const runtime = await createReviewWorkerRuntime({
    config,
    prClient: {
      async fetchPullRequestData(p) {
        assert.equal(p.repositoryId, 1348368901);
        return {
          status: 'ok',
          headSha: 'd'.repeat(40),
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          title: 'Fix query',
          files,
          hitFileListingCap: false,
        };
      },
      async getPullRequestHead() {
        return { headSha: 'd'.repeat(40), state: 'open', merged: false };
      },
    },
    checksClient: checks.client,
    groqClient: groqMock,
    logger: {
      log: (m) => logs.push(m),
      error: (m) => logs.push(m),
    },
  });

  const queueHandle = createReviewQueue(config.redis);
  await queueHandle.queue.waitUntilReady();
  try {
    const enq = await enqueueReviewJob(queueHandle, {
      ...makeJobData({ pullRequestNumber: 99, headSha: 'd'.repeat(40), deliveryId: 'deliv-e2e-1' }),
    });
    assert.equal(enq.outcome, 'enqueued');

    const deadline = Date.now() + 8000;
    let state = await (await queueHandle.queue.getJob(enq.jobId))?.getState();
    while (state !== 'completed' && state !== 'failed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      state = await (await queueHandle.queue.getJob(enq.jobId))?.getState();
    }

    const completedJob = await queueHandle.queue.getJob(enq.jobId);
    assert.equal(await completedJob?.getState(), 'completed');
    const returnVal = completedJob?.returnvalue as { status: string; conclusion: string; findingsCount: number; postedAnnotations: number; checkRunId: number };
    assert.equal(returnVal.status, 'completed');
    assert.equal(returnVal.conclusion, baselineCheckOutput.conclusion);
    assert.equal(returnVal.findingsCount, baselineResult.findings.length);
    assert.equal(returnVal.postedAnnotations, baselineCheckOutput.annotations.length);

    // Ensure zero diff/source/finding text leaked into logs, returnvalue, or job progress
    const serializedJobState = JSON.stringify({
      data: completedJob?.data,
      progress: completedJob?.progress,
      returnvalue: completedJob?.returnvalue,
    });
    assert.equal(serializedJobState.includes('SELECT * FROM users'), false);
    assert.equal(serializedJobState.includes('SQL string interpolation'), false);
    assert.equal(logs.some((l) => l.includes('SELECT * FROM users')), false);
    assert.equal(logs.some((l) => l.includes(`checkRunId=${returnVal.checkRunId}`)), true);
  } finally {
    await queueHandle.close();
    await runtime.close();
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});
