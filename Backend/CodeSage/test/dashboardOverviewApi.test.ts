import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { Pool } from 'pg';
import { loadApiConfig } from '../src/config';
import { migrateUp } from '../src/db/migrator';
import { checkDatabaseHealth, closeDatabasePool, createDatabasePool } from '../src/db/pool';
import { DashboardOverviewData, PgReviewStore } from '../src/db/reviewRepository';
import { createTestConfig, startTestServer } from './helpers/replay';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();

function makeEmptyOverview(): DashboardOverviewData {
  return {
    summary: {
      totalReviewRuns: 0,
      completedReviews: 0,
      failedReviews: 0,
      inProgressReviews: 0,
      totalFindings: 0,
      severityCounts: {
        critical: 0,
        high: 0,
        medium: 0,
        low: 0,
        info: 0,
      },
    },
    dailyReviews: Array.from({ length: 7 }, (_, i) => ({
      date: `2026-12-0${i + 3}`,
      count: 0,
    })),
    findingsBySpecialist: [],
    recentActivity: [],
  };
}

function sendHttpRequest(params: {
  url: string;
  method?: 'GET' | 'POST';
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

test('Phase 1 Dashboard Overview Config: disabled by default and rejects production or non-loopback hosts', () => {
  const defaultCfg = loadApiConfig({
    GITHUB_WEBHOOK_SECRET: 'whsec_test',
    GITHUB_APP_ID: '12345',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  assert.equal(defaultCfg.dashboardApiEnabled, false);
  assert.equal(defaultCfg.database, undefined);
  assert.equal(defaultCfg.dashboardBindHost, undefined);

  assert.throws(
    () =>
      loadApiConfig({
        GITHUB_WEBHOOK_SECRET: 'whsec_test',
        GITHUB_APP_ID: '12345',
        REDIS_URL: 'redis://127.0.0.1:6379',
        DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/codesage',
        DASHBOARD_API_ENABLED: 'true',
        NODE_ENV: 'production',
      }),
    /local development only/
  );

  assert.throws(
    () =>
      loadApiConfig({
        GITHUB_WEBHOOK_SECRET: 'whsec_test',
        GITHUB_APP_ID: '12345',
        REDIS_URL: 'redis://127.0.0.1:6379',
        DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/codesage',
        DASHBOARD_API_ENABLED: 'true',
        RENDER: 'true',
      }),
    /local development only/
  );

  assert.throws(
    () =>
      loadApiConfig({
        GITHUB_WEBHOOK_SECRET: 'whsec_test',
        GITHUB_APP_ID: '12345',
        REDIS_URL: 'redis://127.0.0.1:6379',
        DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/codesage',
        DASHBOARD_API_ENABLED: 'true',
        API_HOST: '0.0.0.0',
      }),
    /loopback/
  );

  assert.throws(
    () =>
      loadApiConfig({
        GITHUB_WEBHOOK_SECRET: 'whsec_test',
        GITHUB_APP_ID: '12345',
        REDIS_URL: 'redis://127.0.0.1:6379',
        DASHBOARD_API_ENABLED: 'true',
      }),
    /DATABASE_URL/
  );

  const localEnabled = loadApiConfig({
    GITHUB_WEBHOOK_SECRET: 'whsec_test',
    GITHUB_APP_ID: '12345',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgresql://codesage_app:secret@127.0.0.1:5432/codesage',
    DASHBOARD_API_ENABLED: 'true',
  });
  assert.equal(localEnabled.dashboardApiEnabled, true);
  assert.equal(localEnabled.dashboardBindHost, '127.0.0.1');
  assert.ok(localEnabled.database);
});

test('Phase 1 Dashboard Overview Security: disabled flag returns 404, non-local/proxied requests blocked, invalid limits rejected, no wildcard CORS', async () => {
  // 1. Disabled by default -> 404
  const disabledServer = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: false }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_disabled' }),
    logger: { log: () => {}, error: () => {} },
  });
  try {
    const res = await fetch(`${disabledServer.baseUrl}/api/overview`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  } finally {
    await disabledServer.close();
  }

  // 2. Enabled locally -> rejects proxied/non-loopback requests (403), invalid limits (400), and POST writes (404)
  let capturedLimit: number | undefined;
  const enabledServer = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_enabled' }),
    getOverviewDataFn: async ({ recentLimit }) => {
      capturedLimit = recentLimit;
      return makeEmptyOverview();
    },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const proxiedRes = await sendHttpRequest({
      url: `${enabledServer.baseUrl}/api/overview`,
      headers: { 'x-forwarded-for': '203.0.113.5' },
    });
    assert.equal(proxiedRes.status, 403);

    const externalHostRes = await sendHttpRequest({
      url: `${enabledServer.baseUrl}/api/overview`,
      headers: { Host: 'codesage-k3ew.onrender.com' },
    });
    assert.equal(externalHostRes.status, 403);

    for (const badLimit of ['0', '-1', '51', 'abc', '10;DROP TABLE review_runs']) {
      const badRes = await fetch(
        `${enabledServer.baseUrl}/api/overview?limit=${encodeURIComponent(badLimit)}`
      );
      assert.equal(badRes.status, 400);
    }

    const writeAttempt = await fetch(`${enabledServer.baseUrl}/api/overview`, { method: 'POST' });
    assert.equal(writeAttempt.status, 404);

    const emptyRes = await fetch(`${enabledServer.baseUrl}/api/overview?limit=5`);
    assert.equal(emptyRes.status, 200);
    assert.equal(emptyRes.headers.get('access-control-allow-origin'), null);
    assert.equal(capturedLimit, 5);

    const json = (await emptyRes.json()) as {
      summary: { totalReviewRuns: number; totalFindings: number };
      dailyReviews: Array<{ date: string; count: number }>;
      recentActivity: unknown[];
      infrastructure: Record<string, string>;
    };
    assert.equal(json.summary.totalReviewRuns, 0);
    assert.equal(json.summary.totalFindings, 0);
    assert.equal(json.dailyReviews.length, 7);
    assert.deepEqual(json.recentActivity, []);
    assert.equal(json.infrastructure.api, 'ok');
    assert.equal(json.infrastructure.postgresql, 'connected');
    assert.equal(json.infrastructure.redis, 'unavailable');
    assert.equal(json.infrastructure.worker, 'unknown');
    assert.equal('groq' in json.infrastructure, false);
  } finally {
    await enabledServer.close();
  }
});

test('Phase 1 Dashboard Overview Response & Error Handling: populated success omits secrets/installation IDs and DB failure returns redacted 503', async () => {
  const populated: DashboardOverviewData = {
    summary: {
      totalReviewRuns: 4,
      completedReviews: 2,
      failedReviews: 1,
      inProgressReviews: 1,
      totalFindings: 9,
      severityCounts: { critical: 1, high: 3, medium: 3, low: 2, info: 0 },
    },
    dailyReviews: Array.from({ length: 7 }, (_, i) => ({
      date: `2026-12-0${i + 3}`,
      count: i === 6 ? 4 : 0,
    })),
    findingsBySpecialist: [
      { agentId: 'security', count: 4 },
      { agentId: 'code-quality', count: 5 },
    ],
    recentActivity: [
      {
        reviewRunId: '09bad4fb-440b-42bb-a353-f58c0564f433',
        repository: 'harshs45/CodeSage',
        prNumber: 4,
        headSha: '8b988c264546',
        status: 'completed',
        coverageStatus: 'FULL',
        conclusion: 'neutral',
        findingsCount: 8,
        timestamp: '2026-12-09T15:00:00.000Z',
      },
    ],
  };

  const server = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_pop' }),
    getOverviewDataFn: async () => populated,
    logger: { log: () => {}, error: () => {} },
  });

  try {
    const res = await fetch(`${server.baseUrl}/api/overview`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, /installationId|installation_id|postgresql:\/\/|DATABASE_URL/);

    const body = JSON.parse(text) as {
      summary: DashboardOverviewData['summary'];
      recentActivity: DashboardOverviewData['recentActivity'];
      infrastructure: { postgresql: string };
    };
    assert.equal(body.summary.totalReviewRuns, 4);
    assert.equal(body.summary.severityCounts.critical, 1);
    assert.equal(body.recentActivity[0].repository, 'harshs45/CodeSage');
    assert.equal(body.infrastructure.postgresql, 'connected');
  } finally {
    await server.close();
  }

  // DB failure must return 503 with zero secret leakage and redact URL in logs
  const errorLogs: string[] = [];
  const failingServer = await startTestServer({
    config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_fail' }),
    getOverviewDataFn: async () => {
      throw new Error('ECONNREFUSED postgresql://codesage:top_secret_pw@127.0.0.1:5432/codesage');
    },
    logger: { log: () => {}, error: (m) => errorLogs.push(m) },
  });

  try {
    const res = await fetch(`${failingServer.baseUrl}/api/overview`);
    assert.equal(res.status, 503);
    const bodyText = await res.text();
    assert.deepEqual(JSON.parse(bodyText), { error: 'Overview data temporarily unavailable' });
    assert.doesNotMatch(bodyText, /top_secret_pw|ECONNREFUSED|postgresql/);
    assert.ok(errorLogs.some((line) => line.includes('DASHBOARD_OVERVIEW_ERROR')));
    assert.ok(errorLogs.every((line) => !line.includes('top_secret_pw')));
  } finally {
    await failingServer.close();
  }
});

test('Phase 1 Dashboard Overview PG Integration: queries real schema safely for empty and populated database states', async (t) => {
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

  const installationId = 9091001;
  const repoId = 9092001;
  const sha = crypto.createHash('sha1').update(`overview-${Date.now()}`).digest('hex');

  try {
    await migrateUp(pool, { logger: { log: () => {}, error: () => {} } });

    const server = await startTestServer({
      config: createTestConfig({ dashboardApiEnabled: true, dashboardBindHost: '127.0.0.1' }),
      enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'r_pg_overview' }),
      dbPool: pool,
      logger: { log: () => {}, error: () => {} },
    });

    try {
      const store = new PgReviewStore(pool);

      // Baseline snapshot (works whether DB starts empty or already has prior runs)
      const beforeRes = await fetch(`${server.baseUrl}/api/overview?limit=10`);
      assert.equal(beforeRes.status, 200);
      const beforeJson = (await beforeRes.json()) as {
        summary: DashboardOverviewData['summary'];
        dailyReviews: Array<{ date: string; count: number }>;
      };
      assert.equal(beforeJson.dailyReviews.length, 7);

      const started = await store.upsertReviewRunStart({
        installationId,
        repositoryId: repoId,
        repositoryOwner: 'harshs45',
        repositoryName: 'CodeSage',
        pullRequestNumber: 404,
        headSha: sha,
        bullmqJobId: `r_${sha}`,
        deliveryId: 'deliv-overview-1',
        model: 'openai/gpt-oss-120b',
      });

      await store.persistReviewResultsBeforePublish({
        installationId,
        reviewRunId: started.reviewRunId,
        reviewResult: {
          status: 'success',
          headSha: sha,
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
          agentReports: [
            {
              agentId: 'security',
              promptVersion: 'security-v1.0.0',
              status: 'succeeded',
              filesRouted: 2,
              batchesPlanned: 1,
              batchesExecuted: 1,
              findingsCount: 2,
              estimatedTokens: 300,
            },
          ],
          findings: [
            {
              severity: 'critical',
              category: 'security',
              filename: 'src/a.ts',
              line: 5,
              message: 'Hardcoded secret check',
              suggestion: 'Remove literal secret.',
              confidence: 'high',
              agentId: 'security',
              promptVersion: 'security-v1.0.0',
            },
            {
              severity: 'medium',
              category: 'maintainability',
              filename: 'src/b.ts',
              line: 12,
              message: 'Duplicated calculation helper',
              suggestion: 'Extract shared helper.',
              confidence: 'medium',
              agentId: 'code-quality',
              promptVersion: 'code-quality-v1.0.0',
            },
          ],
          unanchored: [],
        },
      });

      await store.markReviewRunPublished({
        installationId,
        reviewRunId: started.reviewRunId,
        checkRunId: 9191,
        conclusion: 'failure',
      });

      const afterRes = await fetch(`${server.baseUrl}/api/overview?limit=5`);
      assert.equal(afterRes.status, 200);
      const afterText = await afterRes.text();
      assert.doesNotMatch(afterText, new RegExp(String(installationId)));

      const afterJson = JSON.parse(afterText) as {
        summary: DashboardOverviewData['summary'];
        dailyReviews: Array<{ date: string; count: number }>;
        recentActivity: DashboardOverviewData['recentActivity'];
        infrastructure: { api: string; postgresql: string };
      };

      assert.equal(
        afterJson.summary.totalReviewRuns,
        beforeJson.summary.totalReviewRuns + 1
      );
      assert.equal(
        afterJson.summary.completedReviews,
        beforeJson.summary.completedReviews + 1
      );
      assert.equal(afterJson.summary.totalFindings, beforeJson.summary.totalFindings + 2);
      assert.equal(
        afterJson.summary.severityCounts.critical,
        beforeJson.summary.severityCounts.critical + 1
      );
      assert.equal(
        afterJson.summary.severityCounts.medium,
        beforeJson.summary.severityCounts.medium + 1
      );
      assert.equal(afterJson.dailyReviews.length, 7);
      assert.ok(afterJson.dailyReviews[6].count >= 1);
      assert.equal(afterJson.infrastructure.api, 'ok');
      assert.equal(afterJson.infrastructure.postgresql, 'connected');

      const insertedItem = afterJson.recentActivity.find(
        (item) => item.reviewRunId === started.reviewRunId
      );
      assert.ok(insertedItem);
      assert.equal(insertedItem.repository, 'harshs45/CodeSage');
      assert.equal(insertedItem.prNumber, 404);
      assert.equal(insertedItem.findingsCount, 2);
    } finally {
      await server.close();
    }
  } finally {
    await pool.query('DELETE FROM installations WHERE installation_id = $1', [installationId]);
    await closeDatabasePool(pool);
  }
});
