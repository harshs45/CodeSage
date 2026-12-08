import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import {
  buildPullRequestPayload,
  createLegacyTestConfig as createTestConfig,
  sendSignedWebhook,
  startPhase2TestServer as startTestServer,
} from './helpers/replay';
import { GitHubChecksClient, RemoteCheckRun } from '../src/github';
import { ReviewResult } from '../src/types';

function createChecksSpy(initialRuns: Array<RemoteCheckRun & { headSha?: string }> = []) {
  let nextId = 500;
  const runs = [...initialRuns];
  const creates: Array<{
    headSha: string;
    externalId: string;
    status: string;
    conclusion?: string;
    title?: string;
  }> = [];
  const updates: Array<{
    checkRunId: number;
    status: string;
    conclusion?: string;
    title: string;
    summary: string;
    annotationsCount: number;
  }> = [];

  const client: GitHubChecksClient = {
    async listCheckRunsForRef(params) {
      return runs.filter((r) => !r.headSha || r.headSha === params.ref);
    },
    async createCheckRun(params) {
      const id = nextId++;
      creates.push({
        headSha: params.headSha,
        externalId: params.externalId,
        status: params.status,
        conclusion: params.conclusion,
        title: params.output?.title,
      });
      runs.push({
        id,
        headSha: params.headSha,
        name: params.name,
        status: params.status,
        conclusion: params.conclusion ?? null,
        appId: 4737427,
        title: params.output?.title ?? null,
        annotationCount: 0,
      });
      return { id };
    },
    async updateCheckRun(params) {
      updates.push({
        checkRunId: params.checkRunId,
        status: params.status,
        conclusion: params.conclusion,
        title: params.output.title,
        summary: params.output.summary,
        annotationsCount: params.output.annotations?.length ?? 0,
      });
      const existing = runs.find((r) => r.id === params.checkRunId);
      if (existing) {
        existing.status = params.status;
        existing.conclusion = params.conclusion ?? existing.conclusion;
        existing.title = params.output.title;
      }
    },
    async listCheckRunAnnotations() {
      return [];
    },
  };

  return { client, creates, updates, runs };
}

function cleanResult(headSha: string): ReviewResult {
  return {
    status: 'success',
    headSha,
    findings: [],
    unanchored: [],
    skippedFiles: [],
    coverage: {
      status: 'FULL',
      filesReceived: 1,
      filesReviewed: 1,
      filesExcludedByPolicy: 0,
      filesSkippedByLimits: 0,
      filesTruncated: 0,
      unparseableFiles: 0,
      hitFileListingCap: false,
      reasons: [],
    },
    model: 'openai/gpt-oss-120b',
  };
}

test('Phase 2: CHECK_RUN_ENABLED=false makes zero Checks API calls and keeps Phase 1 dedupe', async () => {
  const config = createTestConfig({ checkRunEnabled: false });
  const spy = createChecksSpy();

  const server = await startTestServer({
    config,
    checksClient: spy.client,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        return cleanResult(headSha);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const res = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ headSha: 'sha-disabled' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-disabled',
    });
    assert.equal(res.status, 202);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(spy.creates.length, 0);
    assert.equal(spy.updates.length, 0);
  } finally {
    await server.close();
  }
});

test('Phase 2: Every handled failure path completes its Check Run as failure (never stuck in_progress or silently passing)', async () => {
  const config = createTestConfig({ checkRunEnabled: true });
  const spy = createChecksSpy();
  let mode: 'github_fail' | 'ai_fail' | 'throw_err' = 'github_fail';

  const server = await startTestServer({
    config,
    checksClient: spy.client,
    githubClient: {
      async fetchPullRequestData(params) {
        if (mode === 'github_fail') {
          return {
            status: 'failed',
            errorCode: 'GITHUB_API_ERROR',
            safeMessage: 'GitHub 502 error',
          };
        }
        if (mode === 'throw_err') {
          throw new Error('Unexpected fetch crash');
        }
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review() {
        return {
          status: 'failed',
          errorCode: 'MODEL_NOT_FOUND',
          safeMessage: 'Model missing',
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    for (const m of ['github_fail', 'ai_fail', 'throw_err'] as const) {
      mode = m;
      const res = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: JSON.stringify(buildPullRequestPayload({ headSha: `sha-${m}` })),
        secret: config.githubWebhookSecret,
        event: 'pull_request',
        deliveryId: `d-${m}`,
      });
      assert.equal(res.status, 202);
      await new Promise((r) => setTimeout(r, 60));
    }

    assert.equal(spy.creates.length, 3);
    assert.equal(spy.updates.length, 3);
    for (const upd of spy.updates) {
      assert.equal(upd.status, 'completed');
      assert.equal(upd.conclusion, 'failure');
      assert.ok(upd.title.startsWith('REVIEW FAILED:'));
    }
  } finally {
    await server.close();
  }
});

test('Phase 2: Per-PR serialization aborts active older review, cancels its Check Run, and runs newer SHA afterward', async () => {
  const config = createTestConfig({ checkRunEnabled: true, maxConcurrentReviews: 2 });
  const spy = createChecksSpy();
  const executionTimeline: string[] = [];
  let concurrentOnSamePr = 0;
  let maxConcurrentObservedOnSamePr = 0;

  let firstAborted = false;
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const server = await startTestServer({
    config,
    checksClient: spy.client,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha, options) {
        concurrentOnSamePr++;
        maxConcurrentObservedOnSamePr = Math.max(maxConcurrentObservedOnSamePr, concurrentOnSamePr);
        executionTimeline.push(`start:${headSha}`);
        try {
          if (headSha === 'sha-old') {
            await Promise.race([
              gate,
              new Promise<void>((resolve) => {
                if (options?.signal?.aborted) {
                  firstAborted = true;
                  resolve();
                  return;
                }
                options?.signal?.addEventListener(
                  'abort',
                  () => {
                    firstAborted = true;
                    resolve();
                  },
                  { once: true }
                );
              }),
            ]);
          }
          executionTimeline.push(`end:${headSha}`);
          return cleanResult(headSha);
        } finally {
          concurrentOnSamePr--;
        }
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 5, headSha: 'sha-old' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-old',
    });

    await new Promise((r) => setTimeout(r, 30));

    // Newer SHA arrives while sha-old is still in-flight
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 5, headSha: 'sha-new' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-new',
    });

    await new Promise((r) => setTimeout(r, 100));
    releaseGate();

    assert.equal(firstAborted, true);
    assert.equal(maxConcurrentObservedOnSamePr, 1);
    assert.deepEqual(executionTimeline, [
      'start:sha-old',
      'end:sha-old',
      'start:sha-new',
      'end:sha-new',
    ]);

    assert.equal(spy.creates.length, 2);
    assert.equal(spy.updates.length, 2);
    assert.equal(spy.updates[0].conclusion, 'cancelled');
    assert.equal(spy.updates[1].conclusion, 'success');
  } finally {
    await server.close();
  }
});

test('Phase 2: Same-SHA reopen does not duplicate completed real review; publish failure allows retry', async () => {
  const config = createTestConfig({ checkRunEnabled: true });
  let failFinalCompletion = true;
  let groqCalls = 0;

  const spy = createChecksSpy();
  const flakyChecksClient: GitHubChecksClient = {
    ...spy.client,
    async updateCheckRun(params) {
      if (params.status === 'completed' && failFinalCompletion) {
        throw Object.assign(new Error('500 error'), { status: 500 });
      }
      return spy.client.updateCheckRun(params);
    },
  };

  const server = await startTestServer({
    config,
    checksClient: flakyChecksClient,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        groqCalls++;
        return cleanResult(headSha);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const body = JSON.stringify(buildPullRequestPayload({ pullNumber: 9, headSha: 'sha-same' }));

    // 1. Review succeeds, Check Run completion fails -> delivery released so retry works
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-same-1',
    });
    // Wait for bounded 500 retries (400ms + 800ms) to finish before redelivering
    const waitStart = Date.now();
    while (
      (server.codeSageApp.getSchedulerState().active > 0 ||
        server.codeSageApp.getSchedulerState().queued > 0) &&
      Date.now() - waitStart < 4000
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(groqCalls, 1);

    // 2. Redeliver SAME deliveryId after publish failure -> retries and completes!
    failFinalCompletion = false;
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-same-1',
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(groqCalls, 2);

    // Update the mock stored run title so listCheckRunsForRef shows completed REVIEW COMPLETE
    spy.runs[spy.runs.length - 1].status = 'completed';
    spy.runs[spy.runs.length - 1].title = 'REVIEW COMPLETE: 0 findings';

    // 3. Reopen PR on same SHA with new delivery ID -> ALREADY REVIEWED, skips Groq!
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(
        buildPullRequestPayload({ action: 'reopened', pullNumber: 9, headSha: 'sha-same' })
      ),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-same-reopen',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(groqCalls, 2);
  } finally {
    await server.close();
  }
});

test('Phase 2: Signed own & foreign check_run/check_suite events and fork/null head.repo PRs are handled safely', async () => {
  const config = createTestConfig({ checkRunEnabled: true, githubAppId: '4737427' });
  const logs: string[] = [];
  const spy = createChecksSpy();
  let groqCalls = 0;

  const forkRejectingChecks: GitHubChecksClient = {
    ...spy.client,
    async createCheckRun(params) {
      if (params.headSha === 'sha-fork-rejected') {
        throw Object.assign(new Error('Unprocessable Entity'), { status: 422 });
      }
      return spy.client.createCheckRun(params);
    },
  };

  const server = await startTestServer({
    config,
    checksClient: forkRejectingChecks,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: true,
          title: 'Fork PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        groqCalls++;
        return cleanResult(headSha);
      },
    },
    logger: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
  });

  try {
    // 1. Own check_run & check_suite events -> IGNORED own check event
    for (const ev of ['check_run', 'check_suite'] as const) {
      const res = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: JSON.stringify({
          action: ev === 'check_run' ? 'rerequested' : 'completed',
          [ev]: { id: 1, app: { id: 4737427 } },
        }),
        secret: config.githubWebhookSecret,
        event: ev,
        deliveryId: `d-own-${ev}`,
      });
      assert.equal(res.status, 202);
    }
    assert.equal(logs.filter((l) => l.includes('IGNORED own check event')).length, 2);

    // 2. Foreign check_run & malformed check_suite -> ignored, no work scheduled
    for (const [ev, body] of [
      ['check_run', { action: 'created', check_run: { app: { id: 9999 } } }],
      ['check_suite', { action: 'requested' }],
    ] as const) {
      const res = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: JSON.stringify(body),
        secret: config.githubWebhookSecret,
        event: ev,
        deliveryId: `d-foreign-${ev}`,
      });
      assert.equal(res.status, 202);
    }
    assert.equal(groqCalls, 0);

    // 3. Fork PR where head.repo === null & GitHub accepts base-repo Check Run
    const basePayload = buildPullRequestPayload({ headSha: 'sha-fork-ok' });
    (basePayload.pull_request as Record<string, unknown>).head = {
      sha: 'sha-fork-ok',
      repo: null,
    };
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(basePayload),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-fork-ok',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(groqCalls, 1);

    // 4. Fork PR where GitHub rejects Check Run with 422 -> CHECK_RUN_REJECTED_FORK, no Groq call
    const rejectedPayload = buildPullRequestPayload({ headSha: 'sha-fork-rejected' });
    (rejectedPayload.pull_request as Record<string, unknown>).head = {
      sha: 'sha-fork-rejected',
      repo: { id: 99999, name: 'fork-repo', owner: { login: 'other-user' } },
    };
    await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(rejectedPayload),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-fork-422',
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(groqCalls, 1);
    assert.ok(logs.some((l) => l.includes('CHECK_RUN_REJECTED_FORK')));
  } finally {
    await server.close();
  }
});

test('Phase 2: Shutdown completes open Check Runs as neutral interrupted', async () => {
  const config = createTestConfig({ checkRunEnabled: true, shutdownGraceMs: 100 });
  const spy = createChecksSpy();

  const server = await startTestServer({
    config,
    checksClient: spy.client,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        // Ignore abort and hang slightly longer than shutdown wait grace
        await new Promise((r) => setTimeout(r, 300));
        return cleanResult(headSha);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  await sendSignedWebhook({
    baseUrl: server.baseUrl,
    rawBody: JSON.stringify(buildPullRequestPayload({ headSha: 'sha-shutdown' })),
    secret: config.githubWebhookSecret,
    event: 'pull_request',
    deliveryId: 'd-shutdown',
  });
  await new Promise((r) => setTimeout(r, 40));

  await server.close();
  assert.equal(spy.creates.length, 1);
  assert.ok(
    spy.updates.some(
      (u) =>
        u.status === 'completed' &&
        u.conclusion === 'failure' &&
        u.title === 'Review interrupted by server shutdown'
    )
  );
});

test('Phase 2: publishFixture script refuses to run without explicit --owner, --repo, and --sha', async () => {
  const scriptPath = path.resolve(process.cwd(), 'dist', 'scripts', 'publishFixture.js');
  const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    execFile(process.execPath, [scriptPath], { timeout: 5000 }, (err, _stdout, stderr) => {
      const code =
        err && typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : err
            ? 1
            : 0;
      resolve({ code, stderr });
    });
  });
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.includes('Missing required arguments'));
});

test('Phase 2: Shutdown avoids duplicate Check Run completion if an in-flight review finishes concurrently', async () => {
  const config = createTestConfig({ checkRunEnabled: true, shutdownGraceMs: 60 });
  const spy = createChecksSpy();
  let releaseReview!: () => void;
  const reviewGate = new Promise<void>((resolve) => {
    releaseReview = resolve;
  });

  const slowUpdateClient: GitHubChecksClient = {
    ...spy.client,
    async updateCheckRun(params) {
      if (params.status === 'completed' && params.output.title === 'Review interrupted by server shutdown') {
        // Release the stuck review while shutdown's completion update is in flight
        releaseReview();
        await new Promise((r) => setTimeout(r, 40));
      }
      return spy.client.updateCheckRun(params);
    },
  };

  const server = await startTestServer({
    config,
    checksClient: slowUpdateClient,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          repoId: 11,
          headRepoIsNull: false,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        await reviewGate;
        return cleanResult(headSha);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  await sendSignedWebhook({
    baseUrl: server.baseUrl,
    rawBody: JSON.stringify(buildPullRequestPayload({ headSha: 'sha-shutdown-race' })),
    secret: config.githubWebhookSecret,
    event: 'pull_request',
    deliveryId: 'd-shutdown-race',
  });
  await new Promise((r) => setTimeout(r, 40));

  await server.close();
  await new Promise((r) => setTimeout(r, 40));

  const completedUpdates = spy.updates.filter((u) => u.status === 'completed');
  assert.equal(completedUpdates.length, 1);
  assert.equal(completedUpdates[0].conclusion, 'failure');
  assert.equal(completedUpdates[0].title, 'Review interrupted by server shutdown');
});
