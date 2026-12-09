import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Pool } from 'pg';
import { migrateUp } from '../src/db/migrator';
import { checkDatabaseHealth, closeDatabasePool, createDatabasePool } from '../src/db/pool';
import {
  ListPullRequestReviewsOptions,
  ListPullRequestReviewsResult,
  PgReviewStore,
  PullRequestReviewDetailResult,
} from '../src/db/reviewRepository';
import { createTestConfig, startTestServer } from './helpers/replay';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();

function sendHttpRequest(params: {
  url: string;
  method?: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(params.url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: params.method ?? 'GET',
        headers: params.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

test('Dashboard Pull Requests API Security & Validation: respects disabled flag, localhost-only guard, allow-listed params, and UUID checks', async () => {
  const validUuid = '09bad4fb-440b-42bb-a353-f58c0564f433';

  // 1. Disabled by default -> 404 on both routes
  const disabledServer = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: false }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_disabled' }),
    logger: { log: () => {}, error: () => {} },
  });
  try {
    assert.equal((await fetch(`${disabledServer.baseUrl}/api/pull-requests`)).status, 404);
    assert.equal(
      (await fetch(`${disabledServer.baseUrl}/api/pull-requests/${validUuid}`)).status,
      404
    );
  } finally {
    await disabledServer.close();
  }

  // 2. Enabled locally -> validates host/proxy, params, UUID, and read-only enforcement
  let capturedOpts: ListPullRequestReviewsOptions | undefined;
  const server = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_pr_sec' }),
    listPullRequestsFn: async (opts): Promise<ListPullRequestReviewsResult> => {
      capturedOpts = opts;
      return {
        pagination: { page: opts.page ?? 1, pageSize: opts.pageSize ?? 20, totalItems: 0, totalPages: 1 },
        items: [],
      };
    },
    getPullRequestDetailFn: async () => null,
    logger: { log: () => {}, error: () => {} },
  });

  try {
    assert.equal(
      (
        await sendHttpRequest({
          url: `${server.baseUrl}/api/pull-requests`,
          headers: { 'x-forwarded-for': '198.51.100.2' },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await sendHttpRequest({
          url: `${server.baseUrl}/api/pull-requests/${validUuid}`,
          headers: { Host: 'codesage-k3ew.onrender.com' },
        })
      ).status,
      403
    );

    // Invalid query parameters rejected with 400
    const badQueries = [
      'page=0',
      'page=-1',
      'page=abc',
      'pageSize=0',
      'pageSize=51',
      'status=unknown',
      'coverage=NONE',
      'sortBy=installation_id',
      'sortBy=recent;DROP%20TABLE%20review_runs',
      'sortOrder=sideways',
      `q=${'a'.repeat(101)}`,
    ];
    for (const qs of badQueries) {
      const badRes = await fetch(`${server.baseUrl}/api/pull-requests?${qs}`);
      assert.equal(badRes.status, 400, `Expected 400 for query: ${qs}`);
    }

    // Invalid UUIDs rejected with 400
    for (const badId of ['not-a-uuid', '123', '09bad4fb-440b-42bb-a353-f58c0564f43g']) {
      const badDetail = await fetch(`${server.baseUrl}/api/pull-requests/${badId}`);
      assert.equal(badDetail.status, 400, `Expected 400 for reviewRunId: ${badId}`);
    }

    // Read-only: write methods rejected
    assert.equal(
      (await fetch(`${server.baseUrl}/api/pull-requests`, { method: 'POST' })).status,
      404
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/api/pull-requests/${validUuid}`, { method: 'DELETE' })).status,
      404
    );

    // Valid empty list & missing UUID detail
    const okList = await fetch(
      `${server.baseUrl}/api/pull-requests?page=2&pageSize=10&q=CodeSage&status=completed&coverage=FULL&sortBy=findings&sortOrder=asc`
    );
    assert.equal(okList.status, 200);
    assert.equal(okList.headers.get('access-control-allow-origin'), null);
    assert.deepEqual(capturedOpts, {
      page: 2,
      pageSize: 10,
      q: 'CodeSage',
      status: 'completed',
      coverage: 'FULL',
      sortBy: 'findings',
      sortOrder: 'asc',
    });

    const missingDetail = await fetch(`${server.baseUrl}/api/pull-requests/${validUuid}`);
    assert.equal(missingDetail.status, 404);
  } finally {
    await server.close();
  }
});

test('Dashboard Pull Requests API Response & Error Handling: omits installation IDs/secrets and redacts DB failures', async () => {
  const validUuid = '09bad4fb-440b-42bb-a353-f58c0564f433';
  const mockDetail: PullRequestReviewDetailResult = {
    review: {
      reviewRunId: validUuid,
      repository: 'harshs45/CodeSage',
      owner: 'harshs45',
      repoName: 'CodeSage',
      prNumber: 4,
      prState: 'open',
      headSha: '8b988c264546bfb2bebbdbfa565b3f4c8ae2779c',
      status: 'completed',
      coverageStatus: 'FULL',
      conclusion: 'neutral',
      model: 'openai/gpt-oss-120b',
      checkRunId: 55001,
      filesReceived: 9,
      filesReviewed: 9,
      filesExcludedByPolicy: 0,
      filesSkippedByLimits: 0,
      filesTruncated: 0,
      unparseableFiles: 0,
      hitFileListingCap: false,
      promptTokens: 1000,
      completionTokens: 250,
      totalTokens: 1250,
      estimatedCostUsd: 0.002,
      filteredFindingsCount: 0,
      revalidatedUnanchoredCount: 0,
      conflictFindingsCount: 0,
      findingsCount: 1,
      anchoredCount: 1,
      unanchoredCount: 0,
      severityCounts: { critical: 0, high: 1, medium: 0, low: 0, info: 0 },
      errorCode: null,
      safeErrorMessage: null,
      findingsPersistedAt: '2026-12-09T15:03:00.000Z',
      checkRunCompletedAt: '2026-12-09T15:03:31.000Z',
      startedAt: '2026-12-09T15:02:40.000Z',
      completedAt: '2026-12-09T15:03:31.000Z',
    },
    findings: [
      {
        sortOrder: 0,
        isAnchored: true,
        filename: 'src/query.ts',
        line: 42,
        severity: 'high',
        category: 'security',
        confidence: 'high',
        primaryAgentId: 'security',
        supportingAgents: ['security', 'database'],
        agreementCount: 2,
        hasConflict: false,
        conflictNote: null,
        message: 'Unsanitized query input.',
        suggestion: 'Use parameterized query.',
        sources: [
          {
            agentId: 'security',
            promptVersion: 'security-v1.0.0',
            severity: 'high',
            confidence: 'high',
            category: 'security',
            line: 42,
            message: 'Unsanitized query input.',
            suggestion: 'Use parameterized query.',
          },
          {
            agentId: 'database',
            promptVersion: 'database-v1.0.0',
            severity: 'medium',
            confidence: 'medium',
            category: 'database',
            line: 42,
            message: 'Unparameterized SQL statement.',
            suggestion: 'Bind query arguments.',
          },
        ],
      },
    ],
    agentRuns: [
      {
        agentId: 'security',
        promptVersion: 'security-v1.0.0',
        model: 'openai/gpt-oss-120b',
        status: 'succeeded',
        attemptCount: 1,
        findingsCount: 1,
        totalTokens: 600,
        errorCode: null,
        safeMessage: null,
      },
    ],
  };

  const server = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_detail' }),
    getPullRequestDetailFn: async () => mockDetail,
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/pull-requests/${validUuid}`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(
      text,
      /installationId|installation_id|bullmqJobId|deliveryId|correlationId|postgresql:\/\//
    );
    const parsed = JSON.parse(text) as PullRequestReviewDetailResult;
    assert.equal(parsed.review.prNumber, 4);
    assert.equal(parsed.findings[0].sources.length, 2);
    assert.equal(parsed.agentRuns[0].agentId, 'security');
  } finally {
    await server.close();
  }

  // DB errors redacted cleanly
  const errorLogs: string[] = [];
  const failServer = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_err' }),
    listPullRequestsFn: async () => {
      throw new Error('FATAL postgres://codesage:pg_secret_pw@127.0.0.1:5432/codesage');
    },
    getPullRequestDetailFn: async () => {
      throw new Error('FATAL postgresql://codesage:pg_secret_pw@127.0.0.1:5432/codesage');
    },
    logger: { log: () => {}, error: (m) => errorLogs.push(m) },
  });

  try {
    const listErr = await fetch(`${failServer.baseUrl}/api/pull-requests`);
    assert.equal(listErr.status, 503);
    const listText = await listErr.text();
    assert.deepEqual(JSON.parse(listText), { error: 'Pull requests data temporarily unavailable' });
    assert.doesNotMatch(listText, /pg_secret_pw|FATAL|postgres/);

    const detailErr = await fetch(`${failServer.baseUrl}/api/pull-requests/${validUuid}`);
    assert.equal(detailErr.status, 503);
    const detailText = await detailErr.text();
    assert.deepEqual(JSON.parse(detailText), { error: 'Pull request detail temporarily unavailable' });
    assert.doesNotMatch(detailText, /pg_secret_pw|FATAL|postgres/);

    assert.ok(errorLogs.length >= 2);
    assert.ok(errorLogs.every((line) => !line.includes('pg_secret_pw')));
  } finally {
    await failServer.close();
  }
});

test('Dashboard Pull Requests PG Integration: pagination, escaped filters, allow-listed sorts, provenance detail, and tenant isolation', async (t) => {
  if (!TEST_DATABASE_URL) {
    t.skip('TEST_DATABASE_URL is not set (never auto-reads .env DATABASE_URL).');
    return;
  }

  const pool: Pool = createDatabasePool({
    databaseUrl: TEST_DATABASE_URL,
    poolMax: 4,
    connectionTimeoutMs: 3000,
    idleTimeoutMs: 10000,
    statementTimeoutMs: 10000,
  });

  const probe = await checkDatabaseHealth(pool, 3000);
  if (!probe.ok) {
    await closeDatabasePool(pool);
    t.skip(`PostgreSQL unreachable on TEST_DATABASE_URL (${probe.error}).`);
    return;
  }

  const installA = 8081001;
  const installB = 8082002;
  const repoIdA = 8083001;
  const repoIdB = 8084002;
  const sha1 = crypto.createHash('sha1').update(`pr-api-1-${Date.now()}`).digest('hex');
  const sha2 = crypto.createHash('sha1').update(`pr-api-2-${Date.now()}`).digest('hex');

  try {
    await migrateUp(pool, { logger: { log: () => {}, error: () => {} } });
    const store = new PgReviewStore(pool);

    const run1 = await store.upsertReviewRunStart({
      installationId: installA,
      repositoryId: repoIdA,
      repositoryOwner: 'harshs45',
      repositoryName: 'pr-api-alpha',
      pullRequestNumber: 101,
      headSha: sha1,
      bullmqJobId: `r_${sha1}`,
      deliveryId: 'deliv-pr-api-1',
      model: 'openai/gpt-oss-120b',
    });

    await store.persistReviewResultsBeforePublish({
      installationId: installA,
      reviewRunId: run1.reviewRunId,
      reviewResult: {
        status: 'success',
        headSha: sha1,
        model: 'openai/gpt-oss-120b',
        skippedFiles: [],
        coverage: {
          status: 'FULL',
          filesReceived: 2,
          filesReviewed: 2,
          filesExcludedByPolicy: 0,
          filesSkippedByLimits: 0,
          filesTruncated: 0,
          unparseableFiles: 0,
          hitFileListingCap: false,
          reasons: [],
        },
        usage: { promptTokens: 400, completionTokens: 100, totalTokens: 500 },
        agentReports: [
          {
            agentId: 'security',
            promptVersion: 'security-v1.0.0',
            status: 'succeeded',
            filesRouted: 2,
            batchesPlanned: 1,
            batchesExecuted: 1,
            findingsCount: 1,
            estimatedTokens: 300,
          },
          {
            agentId: 'database',
            promptVersion: 'database-v1.0.0',
            status: 'succeeded',
            filesRouted: 1,
            batchesPlanned: 1,
            batchesExecuted: 1,
            findingsCount: 1,
            estimatedTokens: 200,
          },
        ],
        findings: [
          {
            severity: 'critical',
            category: 'security',
            filename: 'src/db.ts',
            line: 10,
            message: 'Raw SQL concatenation.',
            suggestion: 'Use prepared statements.',
            confidence: 'high',
            agentId: 'security',
            promptVersion: 'security-v1.0.0',
            agreementCount: 2,
            hasConflict: false,
            sources: [
              {
                agentId: 'security',
                promptVersion: 'security-v1.0.0',
                severity: 'critical',
                confidence: 'high',
                category: 'security',
                line: 10,
                message: 'Raw SQL concatenation.',
                suggestion: 'Use prepared statements.',
              },
              {
                agentId: 'database',
                promptVersion: 'database-v1.0.0',
                severity: 'high',
                confidence: 'medium',
                category: 'database',
                line: 10,
                message: 'Unparameterized DB query.',
                suggestion: 'Bind SQL parameters.',
              },
            ],
          },
          {
            severity: 'low',
            category: 'maintainability',
            filename: 'src/util.ts',
            line: 22,
            message: 'Helper function exceeds length.',
            suggestion: 'Split helper.',
            confidence: 'medium',
            agentId: 'code-quality',
            promptVersion: 'code-quality-v1.0.0',
          },
        ],
        unanchored: [],
      },
    });
    await store.markReviewRunPublished({
      installationId: installA,
      reviewRunId: run1.reviewRunId,
      checkRunId: 4411,
      conclusion: 'failure',
    });

    const run2 = await store.upsertReviewRunStart({
      installationId: installB,
      repositoryId: repoIdB,
      repositoryOwner: 'other-org',
      repositoryName: 'pr-api-beta',
      pullRequestNumber: 202,
      headSha: sha2,
      bullmqJobId: `r_${sha2}`,
      deliveryId: 'deliv-pr-api-2',
      model: 'openai/gpt-oss-120b',
    });
    await store.markReviewRunTerminal({
      installationId: installB,
      reviewRunId: run2.reviewRunId,
      status: 'failed',
      conclusion: 'failure',
      errorCode: 'PROVIDER_ERROR',
      safeErrorMessage: 'Simulated transient error',
    });

    const server = await startTestServer({
      config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
      enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_pg_pr' }),
      dbPool: pool,
      logger: { log: () => {}, error: () => {} },
    });

    try {
      // Search by repository substring & check pagination + severity counts
      const listRes = await fetch(
        `${server.baseUrl}/api/pull-requests?q=pr-api&page=1&pageSize=1&sortBy=findings&sortOrder=desc`
      );
      assert.equal(listRes.status, 200);
      const listText = await listRes.text();
      assert.doesNotMatch(
        listText,
        new RegExp(`${installA}|${installB}|deliv-pr-api|bullmq`)
      );

      const listJson = JSON.parse(listText) as ListPullRequestReviewsResult;
      assert.equal(listJson.pagination.page, 1);
      assert.equal(listJson.pagination.pageSize, 1);
      assert.ok(listJson.pagination.totalItems >= 2);
      assert.equal(listJson.items.length, 1);
      assert.equal(listJson.items[0].reviewRunId, run1.reviewRunId);
      assert.equal(listJson.items[0].findingsCount, 2);
      assert.equal(listJson.items[0].severityCounts.critical, 1);
      assert.equal(listJson.items[0].severityCounts.low, 1);

      // Escaped '%' wildcard search should not match rows that lack literal '%'
      const percentSearch = await fetch(
        `${server.baseUrl}/api/pull-requests?q=${encodeURIComponent('%')}`
      );
      assert.equal(percentSearch.status, 200);
      const percentJson = (await percentSearch.json()) as ListPullRequestReviewsResult;
      assert.equal(percentJson.items.some((i) => i.reviewRunId === run1.reviewRunId), false);

      // Detail endpoint returns consolidated findings, relational provenance sources, and agent runs
      const detailRes = await fetch(
        `${server.baseUrl}/api/pull-requests/${run1.reviewRunId}`
      );
      assert.equal(detailRes.status, 200);
      const detailText = await detailRes.text();
      assert.doesNotMatch(
        detailText,
        new RegExp(`${installA}|${installB}|deliv-pr-api|bullmq`)
      );

      const detailJson = JSON.parse(detailText) as PullRequestReviewDetailResult;
      assert.equal(detailJson.review.reviewRunId, run1.reviewRunId);
      assert.equal(detailJson.review.repository, 'harshs45/pr-api-alpha');
      assert.equal(detailJson.review.checkRunId, 4411);
      assert.equal(detailJson.review.findingsCount, 2);
      assert.equal(detailJson.findings[0].sources.length, 2);
      assert.equal(detailJson.findings[0].agreementCount, 2);
      assert.ok(detailJson.agentRuns.some((a) => a.agentId === 'security'));

      // Verify tenant-scoped repository isolation directly
      const scopedListA = await store.listPullRequestReviews({ installationId: installA });
      assert.ok(scopedListA.items.every((i) => i.reviewRunId !== run2.reviewRunId));
      const crossTenantDetail = await store.getPullRequestReviewDetail({
        reviewRunId: run2.reviewRunId,
        installationId: installA,
      });
      assert.equal(crossTenantDetail, null);
    } finally {
      await server.close();
    }
  } finally {
    await pool.query('DELETE FROM installations WHERE installation_id IN ($1, $2)', [
      installA,
      installB,
    ]);
    await closeDatabasePool(pool);
  }
});

test('Dashboard Pull Requests Compiled Entrypoint: dist/server.js mounts /api/overview, /api/pull-requests, and /api/pull-requests/:reviewRunId cleanly', async () => {
  const getFreePort = () =>
    new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolve(port));
      });
    });

  const testPort = await getFreePort();
  const deadPort = await getFreePort();
  const serverEntry = path.resolve(process.cwd(), 'dist', 'server.js');
  const child = spawn(process.execPath, [serverEntry], {
    cwd: os.tmpdir(),
    env: {
      PATH: process.env.PATH ?? '',
      NODE_ENV: 'development',
      PORT: String(testPort),
      API_HOST: '127.0.0.1',
      DASHBOARD_API_ENABLED: 'true',
      GITHUB_WEBHOOK_SECRET: 'entry-test-secret',
      GITHUB_APP_ID: '4737427',
      REDIS_URL: `redis://127.0.0.1:${deadPort}`,
      DATABASE_URL: `postgresql://codesage:dummy@127.0.0.1:${deadPort}/codesage`,
      DATABASE_CONNECT_TIMEOUT_MS: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`Server boot timeout. stdout=${stdout} stderr=${stderr}`)),
        10000
      );
      const onData = () => {
        if (stdout.includes(`Server listening on port ${testPort}`)) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on('data', onData);
      child.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited early (${code}). stderr=${stderr}`));
      });
    });

    const overviewRes = await fetch(`http://127.0.0.1:${testPort}/api/overview?limit=1`);
    assert.notEqual(overviewRes.status, 404);
    assert.equal(overviewRes.status, 503);

    const listRes = await fetch(
      `http://127.0.0.1:${testPort}/api/pull-requests?page=1&pageSize=10`
    );
    const listText = await listRes.text();
    assert.equal(listText.includes('Cannot GET /api/pull-requests'), false);
    assert.equal(listRes.status, 503);
    assert.deepEqual(JSON.parse(listText), {
      error: 'Pull requests data temporarily unavailable',
    });

    const detailRes = await fetch(
      `http://127.0.0.1:${testPort}/api/pull-requests/09bad4fb-440b-42bb-a353-f58c0564f433`
    );
    const detailText = await detailRes.text();
    assert.equal(detailText.includes('Cannot GET /api/pull-requests'), false);
    assert.equal(detailRes.status, 503);
    assert.deepEqual(JSON.parse(detailText), {
      error: 'Pull request detail temporarily unavailable',
    });
  } finally {
    child.kill();
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(resolve, 2000);
    });
  }
});
