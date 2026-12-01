import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPullRequestPayload,
  createTestConfig,
  sendSignedWebhook,
  startTestServer,
} from './helpers/replay';
import { computeGitHubSignature } from '../src/webhook/verifySignature';

test('GET /health returns { status: "ok" } without calling GitHub or Groq', async () => {
  let githubCalled = false;
  let groqCalled = false;
  const server = await startTestServer({
    config: createTestConfig(),
    githubClient: {
      async fetchPullRequestData() {
        githubCalled = true;
        throw new Error('Should not be called');
      },
    },
    reviewer: {
      async review() {
        groqCalled = true;
        throw new Error('Should not be called');
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const res = await fetch(`${server.baseUrl}/health`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { status: string };
    assert.deepEqual(json, { status: 'ok' });
    assert.equal(githubCalled, false);
    assert.equal(groqCalled, false);
  } finally {
    await server.close();
  }
});

test('Webhook rejects missing, malformed, invalid, and tampered signatures with 401 and never starts review', async () => {
  const config = createTestConfig();
  let reviewCalls = 0;

  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData() {
        reviewCalls++;
        return {
          status: 'ok',
          headSha: 'abc1234567890def',
          title: 'PR',
          files: [],
          hitFileListingCap: false,
        };
      },
    },
    reviewer: {
      async review(_input, headSha) {
        reviewCalls++;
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
          model: config.groqModel,
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    // Non-canonical whitespace in raw JSON bytes proves raw-body HMAC verification works
    const prettyRawBody = Buffer.from(
      JSON.stringify(buildPullRequestPayload(), null, 2),
      'utf8'
    );

    // 1. Missing signature
    const missing = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: prettyRawBody,
      event: 'pull_request',
      deliveryId: 'deliv-1',
    });
    assert.equal(missing.status, 401);

    // 2. Malformed signature (wrong prefix / length / non-hex)
    const malformed = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: prettyRawBody,
      signatureHeader: 'sha256=not-64-hex',
      event: 'pull_request',
      deliveryId: 'deliv-2',
    });
    assert.equal(malformed.status, 401);

    // 3. Wrong signature (signed with different secret)
    const wrongSig = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: prettyRawBody,
      secret: 'wrong-secret',
      event: 'pull_request',
      deliveryId: 'deliv-3',
    });
    assert.equal(wrongSig.status, 401);

    // 4. Tampered body after signing original bytes
    const originalSig = computeGitHubSignature(prettyRawBody, config.githubWebhookSecret);
    const tamperedBody = Buffer.from(
      prettyRawBody.toString('utf8').replace('Test PR', 'Tampered PR'),
      'utf8'
    );
    const tampered = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: tamperedBody,
      signatureHeader: originalSig,
      event: 'pull_request',
      deliveryId: 'deliv-4',
    });
    assert.equal(tampered.status, 401);

    // 5. Valid signature over pretty-printed raw bytes -> 202!
    const valid = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: prettyRawBody,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'deliv-5',
    });
    assert.equal(valid.status, 202);

    // Wait briefly for async background review
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(reviewCalls, 2); // Only the valid request triggered github + reviewer
  } finally {
    await server.close();
  }
});

test('Webhook returns 400 for valid signature with invalid JSON and 413 for oversized body', async () => {
  const config = createTestConfig();
  const server = await startTestServer({
    config,
    githubClient: {
      async fetchPullRequestData() {
        throw new Error('Should not be called');
      },
    },
    reviewer: {
      async review() {
        throw new Error('Should not be called');
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    // Valid signature over malformed JSON
    const badJson = Buffer.from('{ "action": "opened", ', 'utf8');
    const badJsonRes = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: badJson,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'deliv-bad-json',
    });
    assert.equal(badJsonRes.status, 400);

    // Oversized body (> 25 MB)
    const oversized = Buffer.alloc(25 * 1024 * 1024 + 1024, 0x61);
    const overRes = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: oversized,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'deliv-oversized',
    });
    assert.equal(overRes.status, 413);

    // Wrong Content-Type with malformed signature still returns 401
    const wrongTypeBadSig = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload()),
      signatureHeader: 'sha256=bad',
      contentType: 'application/x-www-form-urlencoded',
      event: 'pull_request',
      deliveryId: 'deliv-wrong-ct-bad-sig',
    });
    assert.equal(wrongTypeBadSig.status, 401);

    // Wrong Content-Type with valid-format signature returns 415
    const wrongTypeValidFormat = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify(buildPullRequestPayload()),
      secret: config.githubWebhookSecret,
      contentType: 'application/x-www-form-urlencoded',
      event: 'pull_request',
      deliveryId: 'deliv-wrong-ct',
    });
    assert.equal(wrongTypeValidFormat.status, 415);
  } finally {
    await server.close();
  }
});
