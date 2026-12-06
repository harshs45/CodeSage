import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPullRequestPayload,
  createTestConfig,
  sendSignedWebhook,
  startTestServer,
} from './helpers/replay';
import { QueueUnavailableError } from '../src/queue/reviewQueue';
import { InProcessReviewScheduler } from '../src/webhook/reviewScheduler';

test('Webhook filters events, unsupported actions, and drafts; processes all 4 supported actions', async () => {
  const config = createTestConfig();
  const queuedShas: string[] = [];

  const server = await startTestServer({
    config,
    enqueueFn: async (payload) => {
      queuedShas.push(payload.headSha);
      return { outcome: 'enqueued', jobId: `j_${payload.headSha}` };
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
      rawBody: JSON.stringify(buildPullRequestPayload({ action: 'closed', headSha: '1'.repeat(40) })),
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
        buildPullRequestPayload({ action: 'opened', draft: true, headSha: '2'.repeat(40) })
      ),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-draft',
    });
    assert.equal(draftRes.status, 202);
    assert.deepEqual((draftRes.body as { status: string }).status, 'ignored');

    // Supported actions processed
    const actionShas: Record<string, string> = {
      opened: 'a'.repeat(40),
      synchronize: 'b'.repeat(40),
      reopened: 'c'.repeat(40),
      ready_for_review: 'd'.repeat(40),
    };
    for (const [action, sha] of Object.entries(actionShas)) {
      const res = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: JSON.stringify(buildPullRequestPayload({ action, headSha: sha })),
        secret: config.githubWebhookSecret,
        event: 'pull_request',
        deliveryId: `d-${action}`,
      });
      assert.equal(res.status, 202);
      assert.equal((res.body as { status: string }).status, 'accepted');
    }

    assert.deepEqual(queuedShas.sort(), Object.values(actionShas).sort());
  } finally {
    await server.close();
  }
});

test('Webhook deduplicates delivery IDs and allows retrying a failed enqueue', async () => {
  const config = createTestConfig();
  let attempt = 0;
  let seenSuccess = false;

  const server = await startTestServer({
    config,
    enqueueFn: async () => {
      attempt++;
      if (attempt === 1) {
        throw new QueueUnavailableError('Redis unreachable during enqueue');
      }
      if (!seenSuccess) {
        seenSuccess = true;
        return { outcome: 'enqueued', jobId: 'job-retry-1' };
      }
      return { outcome: 'duplicate', jobId: 'job-retry-1', existingState: 'waiting' };
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const body = JSON.stringify(buildPullRequestPayload({ headSha: 'e'.repeat(40) }));

    // Attempt 1 fails -> returns 503 and delivery is NOT recorded
    const first = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'same-delivery-1',
    });
    assert.equal(first.status, 503);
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
    assert.equal(attempt, 2);

    // Redelivery after enqueue is ignored as duplicate
    const dup = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'same-delivery-1',
    });
    assert.equal(dup.status, 202);
    assert.equal((dup.body as { status: string }).status, 'duplicate');
    assert.equal(attempt, 3);
  } finally {
    await server.close();
  }
});

test('Webhook returns 202 promptly while no worker is running', async () => {
  const config = createTestConfig();
  const logs: string[] = [];

  const server = await startTestServer({
    config,
    enqueueFn: async (payload) => ({
      outcome: 'enqueued',
      jobId: `job_${payload.pullRequestNumber}`,
    }),
    logger: {
      log: (msg) => logs.push(msg),
      error: () => {},
    },
  });

  try {
    const startMs = Date.now();
    const res = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ pullNumber: 7, headSha: 'f'.repeat(40) })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-fast',
    });
    assert.equal(res.status, 202);
    assert.ok(Date.now() - startMs < 1000, 'Webhook must return 202 promptly without waiting for worker');
    assert.ok(logs.some((m) => m.includes('Webhook queued')));
  } finally {
    await server.close();
  }
});

test('Enqueue error returns 503 with sanitized log without crashing server', async () => {
  const config = createTestConfig();
  const errors: string[] = [];

  const server = await startTestServer({
    config,
    enqueueFn: async () => {
      throw new QueueUnavailableError('ECONNREFUSED redis://default:secret_pw@127.0.0.1:6379');
    },
    logger: {
      log: () => {},
      error: (msg) => errors.push(msg),
    },
  });

  try {
    const res = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload({ headSha: '9'.repeat(40) })),
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'd-err',
    });
    assert.equal(res.status, 503);
    assert.ok(errors.some((e) => e.includes('WEBHOOK_ENQUEUE_UNAVAILABLE')));
    assert.equal(
      errors.some((e) => e.includes('secret_pw')),
      false
    );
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
