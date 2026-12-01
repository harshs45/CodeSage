import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPullRequestPayload,
  createTestConfig,
  sendSignedWebhook,
  startTestServer,
} from './helpers/replay';
import { ReviewResult } from '../src/types';
import { InProcessReviewScheduler } from '../src/webhook/reviewScheduler';

function emptySuccess(headSha: string, model: string): ReviewResult {
  return {
    status: 'success',
    headSha,
    findings: [],
    unanchored: [],
    skippedFiles: [],
    coverage: {
      status: 'FULL',
      filesReceived: 0,
      filesReviewed: 0,
      filesExcludedByPolicy: 0,
      filesSkippedByLimits: 0,
      filesTruncated: 0,
      unparseableFiles: 0,
      hitFileListingCap: false,
      reasons: [],
    },
    model,
  };
}

test('Webhook filters events, unsupported actions, and drafts; processes all 4 supported actions', async () => {
  const config = createTestConfig();
  const processedActions: string[] = [];

  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        processedActions.push(headSha);
        return emptySuccess(headSha, config.groqModel);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    // Non-PR event ignored
    const pingRes = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify({ zen: 'ok', installation: { id: 1 } }),
      secret: config.githubWebhookSecret,
      event: 'ping',
      deliveryId: 'd-ping',
    });
    assert.equal(pingRes.status, 202);
    assert.deepEqual((pingRes.body as { status: string }).status, 'ignored');

    // Unsupported PR action ignored
    const closedRes = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ action: 'closed', headSha: 'sha-closed' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-closed',
    });
    assert.equal(closedRes.status, 202);
    assert.deepEqual((closedRes.body as { status: string }).status, 'ignored');

    // Draft PR skipped
    const draftRes = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(
        buildPullRequestPayload({ action: 'opened', draft: true, headSha: 'sha-draft' })
      ),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-draft',
    });
    assert.equal(draftRes.status, 202);
    assert.deepEqual((draftRes.body as { status: string }).status, 'ignored');

    // Supported actions processed
    for (const action of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
      const res = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: JSON.stringify(buildPullRequestPayload({ action, headSha: `sha-${action}` })),
        secret: config.githubWebhookSecret,
        event: 'pull_request',
        deliveryId: `d-${action}`,
      });
      assert.equal(res.status, 202);
      assert.equal((res.body as { status: string }).status, 'accepted');
    }

    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(processedActions.sort(), [
      'sha-opened',
      'sha-ready_for_review',
      'sha-reopened',
      'sha-synchronize',
    ]);
  } finally {
    await server.close();
  }
});

test('Webhook deduplicates delivery IDs and allows retrying a failed delivery', async () => {
  const config = createTestConfig();
  let attempt = 0;

  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        attempt++;
        if (attempt === 1) {
          return {
            status: 'failed',
            errorCode: 'PROVIDER_ERROR',
            safeMessage: 'Simulated transient failure',
          };
        }
        return emptySuccess(headSha, config.groqModel);
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const body = JSON.stringify(buildPullRequestPayload({ headSha: 'sha-retry' }));

    // Attempt 1 fails -> key released
    const first = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'same-delivery-1',
    });
    assert.equal(first.status, 202);
    assert.equal((first.body as { status: string }).status, 'accepted');

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(attempt, 1);

    // Redelivery of same delivery ID retries and succeeds!
    const retry = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'same-delivery-1',
    });
    assert.equal(retry.status, 202);
    assert.equal((retry.body as { status: string }).status, 'accepted');

    await new Promise((r) => setTimeout(r, 50));
    assert.equal(attempt, 2);

    // Redelivery after success is ignored as duplicate
    const dup = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'same-delivery-1',
    });
    assert.equal(dup.status, 202);
    assert.equal((dup.body as { status: string }).status, 'duplicate');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(attempt, 2);
  } finally {
    await server.close();
  }
});

test('Webhook returns promptly while AI is slow, caps concurrency, logs overflow, and supersedes stale SHA', async () => {
  const config = createTestConfig({ maxConcurrentReviews: 1, maxQueuedReviews: 1 });
  const logs: string[] = [];
  const errors: string[] = [];
  const reviewedShas: string[] = [];

  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData(params) {
        return {
          status: 'ok',
          headSha: params.expectedHeadSha,
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        if (headSha === 'sha-1') {
          await firstGate;
        }
        reviewedShas.push(headSha);
        return emptySuccess(headSha, config.groqModel);
      },
    },
    logger: {
      log: (msg) => logs.push(msg),
      error: (msg) => errors.push(msg),
    },
  });

  try {
    const startMs = Date.now();
    // 1. Starts immediately and blocks on gate
    const r1 = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 7, headSha: 'sha-1' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-1',
    });
    assert.equal(r1.status, 202);
    assert.ok(Date.now() - startMs < 1000, 'Webhook must return 202 promptly without waiting for AI');

    // 2. Queued (maxQueuedReviews = 1), same PR with sha-2
    const r2 = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 7, headSha: 'sha-2' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-2',
    });
    assert.equal(r2.status, 202);

    // 3. Rapid push sha-3 on SAME PR replaces queued sha-2 in-place (supersedes sha-2)
    const r3 = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 7, headSha: 'sha-3' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-3',
    });
    assert.equal(r3.status, 202);
    assert.equal((r3.body as { status: string }).status, 'accepted');

    // 4. Different PR (#8) overflows queue (active=1, queued=1 -> overloaded)
    const r4 = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 8, headSha: 'sha-other-pr' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-4',
    });
    assert.equal(r4.status, 202);
    assert.equal((r4.body as { status: string }).status, 'overloaded');

    releaseFirst();
    await new Promise((r) => setTimeout(r, 80));

    // sha-1 finished (labeled superseded by sha-3), sha-2 was superseded in queue, sha-3 ran, PR #8 hit overload
    assert.deepEqual(reviewedShas, ['sha-1', 'sha-3']);
    assert.ok(logs.some((m) => m.includes('REVIEW SKIPPED: overloaded')));
    assert.ok(logs.some((m) => m.includes('SUPERSEDED')));
    assert.ok(logs.some((m) => m.includes('Superseded: YES (newer SHA: sha-3)')));
  } finally {
    await server.close();
  }
});

test('Background unexpected exception is caught and logged safely without crashing', async () => {
  const config = createTestConfig();
  const errors: string[] = [];

  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData() {
        throw new Error('Unexpected GitHub client crash');
      },
    },
    reviewer: {
      async review() {
        throw new Error('Should not reach reviewer');
      },
    },
    logger: {
      log: () => {},
      error: (msg) => errors.push(msg),
    },
  });

  try {
    const res = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ headSha: 'sha-crash' })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-crash',
    });
    assert.equal(res.status, 202);

    await new Promise((r) => setTimeout(r, 50));
    assert.ok(errors.some((e) => e.includes('REVIEW FAILED:') && e.includes('UNEXPECTED_ERROR')));
  } finally {
    await server.close();
  }
});

test('InProcessReviewScheduler.shutdown drains queued jobs and logs abandoned in-flight jobs on timeout', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const abandoned: string[] = [];
  let releaseInFlight!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseInFlight = resolve;
  });

  const scheduler = new InProcessReviewScheduler({
    maxConcurrent: 1,
    maxQueued: 2,
    logger: {
      log: (m) => logs.push(m),
      error: (m) => errors.push(m),
    },
  });

  scheduler.enqueue({
    deliveryId: 'd-inflight',
    prKey: 'harshs45/CodeSage-Test#1',
    headSha: 'sha1',
    run: async () => {
      await gate;
    },
    onSupersededBeforeStart: () => {},
    onOverloaded: () => {},
    onAbandoned: (r) => abandoned.push(`inflight:${r}`),
  });

  scheduler.enqueue({
    deliveryId: 'd-queued',
    prKey: 'harshs45/CodeSage-Test#2',
    headSha: 'sha2',
    run: async () => {},
    onSupersededBeforeStart: () => {},
    onOverloaded: () => {},
    onAbandoned: (r) => abandoned.push(`queued:${r}`),
  });

  await scheduler.shutdown(30);
  assert.ok(logs.some((l) => l.includes('ABANDONED QUEUED REVIEW')));
  assert.ok(errors.some((e) => e.includes('ABANDONED IN-FLIGHT REVIEW')));
  assert.deepEqual(abandoned, ['queued:shutdown_before_start']);

  const late = scheduler.enqueue({
    deliveryId: 'd-late',
    prKey: 'harshs45/CodeSage-Test#3',
    headSha: 'sha3',
    run: async () => {},
    onSupersededBeforeStart: () => {},
    onOverloaded: () => {},
    onAbandoned: (r) => abandoned.push(`late:${r}`),
  });
  assert.equal(late, 'shutting_down');
  assert.ok(abandoned.includes('late:shutdown'));

  releaseInFlight();
  await new Promise((r) => setTimeout(r, 20));
});
