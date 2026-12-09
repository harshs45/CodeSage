import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test, { after, before } from 'node:test';
import { Pool } from 'pg';
import { loadWorkerConfig, WorkerConfig } from '../src/config';
import { getMigrationStatus, migrateDown, migrateUp } from '../src/db/migrator';
import { checkDatabaseHealth, closeDatabasePool, createDatabasePool } from '../src/db/pool';
import { PgReviewStore, TenantIsolationError } from '../src/db/reviewRepository';
import { CheckRunPublisher, OpenCheckRunRegistry } from '../src/checks/checkRunPublisher';
import { executeWorkerReviewJob } from '../src/workerPipeline';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();

function makeTestWorkerConfig(): WorkerConfig {
  return loadWorkerConfig({
    GITHUB_APP_ID: '99999',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: 'gsk_test_key',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: TEST_DATABASE_URL,
  });
}

let testPool: Pool | undefined;
let pgAvailable = false;
let skipReason = '';

before(async () => {
  if (!TEST_DATABASE_URL) {
    skipReason = 'TEST_DATABASE_URL is not set (never auto-reads .env DATABASE_URL).';
    return;
  }
  const dbCfg = {
    databaseUrl: TEST_DATABASE_URL,
    poolMax: 5,
    connectionTimeoutMs: 3000,
    idleTimeoutMs: 10000,
    statementTimeoutMs: 10000,
  };
  testPool = createDatabasePool(dbCfg);
  const probe = await checkDatabaseHealth(testPool, 3000);
  if (!probe.ok) {
    skipReason = `PostgreSQL unreachable on TEST_DATABASE_URL (${probe.error}).`;
    await closeDatabasePool(testPool);
    testPool = undefined;
    return;
  }
  pgAvailable = true;
  await migrateUp(testPool, { logger: { log: () => {}, error: () => {} } });
});

after(async () => {
  if (testPool) {
    await closeDatabasePool(testPool);
  }
});

test('Phase 5 PG Integration: SQL migration up, status, clean rollback, and re-apply', async (t) => {
  if (!pgAvailable || !testPool) {
    t.skip(skipReason);
    return;
  }

  // Ensure clean down -> up cycle verifies reversible schema
  await migrateDown(testPool, { steps: 10, logger: { log: () => {}, error: () => {} } });
  const emptyTables = await testPool.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name IN (
         'installations', 'repositories', 'pull_requests', 'review_runs',
         'agent_runs', 'agent_findings', 'findings', 'finding_sources'
       )`
  );
  assert.equal(emptyTables.rows[0].count, '0');

  const upRes = await migrateUp(testPool, { logger: { log: () => {}, error: () => {} } });
  assert.deepEqual(upRes.applied, ['0001']);

  const status = await getMigrationStatus(testPool);
  assert.equal(status.applied.length, 1);
  assert.equal(status.pending.length, 0);

  const createdTables = await testPool.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_name IN (
         'installations', 'repositories', 'pull_requests', 'review_runs',
         'agent_runs', 'agent_findings', 'findings', 'finding_sources'
       )`
  );
  assert.equal(createdTables.rows[0].count, '8');
});

test('Phase 5 PG Integration: idempotent persistence & tenant isolation across installations', async (t) => {
  if (!pgAvailable || !testPool) {
    t.skip(skipReason);
    return;
  }

  await migrateUp(testPool, { logger: { log: () => {}, error: () => {} } });
  const store = new PgReviewStore(testPool);
  const sha = crypto.createHash('sha1').update(`phase5-${Date.now()}`).digest('hex');
  const installA = 1001001;
  const installB = 2002002;
  const sharedRepoId = 777001;

  try {
    const startA1 = await store.upsertReviewRunStart({
      installationId: installA,
      repositoryId: sharedRepoId,
      repositoryOwner: 'org-a',
      repositoryName: 'shared-name',
      pullRequestNumber: 12,
      headSha: sha,
      bullmqJobId: `r_${sha}`,
      deliveryId: 'deliv-a-1',
      correlationId: 'corr-a',
      model: 'openai/gpt-oss-120b',
    });

    await store.persistReviewResultsBeforePublish({
      installationId: installA,
      reviewRunId: startA1.reviewRunId,
      summaryMarkdown: 'Review summary for tenant A.',
      reviewResult: {
        status: 'success',
        headSha: sha,
        model: 'openai/gpt-oss-120b',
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
        usage: { promptTokens: 400, completionTokens: 120, totalTokens: 520 },
        agentReports: [
          {
            agentId: 'security',
            promptVersion: 'security-v1.0.0',
            status: 'succeeded',
            filesRouted: 1,
            batchesPlanned: 1,
            batchesExecuted: 1,
            findingsCount: 1,
            estimatedTokens: 300,
            usage: { promptTokens: 200, completionTokens: 60, totalTokens: 260 },
          },
          {
            agentId: 'database',
            promptVersion: 'database-v1.0.0',
            status: 'succeeded',
            filesRouted: 1,
            batchesPlanned: 1,
            batchesExecuted: 1,
            findingsCount: 1,
            estimatedTokens: 300,
            usage: { promptTokens: 200, completionTokens: 60, totalTokens: 260 },
          },
        ],
        findings: [
          {
            severity: 'critical',
            category: 'security',
            filename: 'src/repo.ts',
            line: 14,
            message: 'SQL injection via template string.',
            suggestion: 'Use parameterized queries.',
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
                line: 14,
                message: 'SQL injection via template string.',
                suggestion: 'Use parameterized queries.',
              },
              {
                agentId: 'database',
                promptVersion: 'database-v1.0.0',
                severity: 'high',
                confidence: 'medium',
                category: 'database',
                line: 14,
                message: 'Unparameterized SQL statement.',
                suggestion: 'Bind query arguments.',
              },
            ],
          },
        ],
        unanchored: [],
      },
    });

    await store.markReviewRunPublished({
      installationId: installA,
      reviewRunId: startA1.reviewRunId,
      checkRunId: 55501,
      conclusion: 'failure',
    });

    // Idempotent redelivery for exact same tenant/repo/PR/SHA
    const startA2 = await store.upsertReviewRunStart({
      installationId: installA,
      repositoryId: sharedRepoId,
      repositoryOwner: 'org-a',
      repositoryName: 'shared-name',
      pullRequestNumber: 12,
      headSha: sha,
      bullmqJobId: `r_${sha}`,
      deliveryId: 'deliv-a-redelivery',
      model: 'openai/gpt-oss-120b',
    });
    assert.equal(startA2.reviewRunId, startA1.reviewRunId);
    assert.ok(startA2.succeededAgents.security);
    assert.ok(startA2.succeededAgents.database);

    const runRow = await store.getReviewRunByHeadSha({
      installationId: installA,
      repositoryId: sharedRepoId,
      pullRequestNumber: 12,
      headSha: sha,
    });
    assert.ok(runRow);
    assert.equal(runRow.status, 'completed');
    assert.equal(runRow.conclusion, 'failure');
    assert.ok(runRow.findingsPersistedAt);
    assert.ok(runRow.checkRunCompletedAt);
    assert.ok(runRow.findingsPersistedAt.getTime() <= runRow.checkRunCompletedAt.getTime());

    const findingsA = await store.getConsolidatedFindingsForReview({
      installationId: installA,
      reviewRunId: startA1.reviewRunId,
    });
    assert.equal(findingsA.length, 1);
    assert.equal(findingsA[0].agreementCount, 2);
    assert.equal(findingsA[0].sources.length, 2);

    // Tenant B with identical repoId/prNumber/headSha stays completely isolated
    const startB = await store.upsertReviewRunStart({
      installationId: installB,
      repositoryId: sharedRepoId,
      repositoryOwner: 'org-b',
      repositoryName: 'shared-name',
      pullRequestNumber: 12,
      headSha: sha,
      bullmqJobId: `r_b_${sha}`,
      deliveryId: 'deliv-b-1',
      model: 'openai/gpt-oss-120b',
    });
    assert.notEqual(startB.reviewRunId, startA1.reviewRunId);

    // Tenant B cannot read Tenant A's review findings or agent runs
    const crossFindings = await store.getConsolidatedFindingsForReview({
      installationId: installB,
      reviewRunId: startA1.reviewRunId,
    });
    assert.equal(crossFindings.length, 0);
    const crossAgents = await store.getAgentRunsForReview({
      installationId: installB,
      reviewRunId: startA1.reviewRunId,
    });
    assert.equal(crossAgents.length, 0);

    // Tenant B cannot overwrite Tenant A's review run
    await assert.rejects(
      () =>
        store.markReviewRunPublished({
          installationId: installB,
          reviewRunId: startA1.reviewRunId,
          checkRunId: 999,
          conclusion: 'success',
        }),
      TenantIsolationError
    );

    const dupRuns = await testPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM review_runs
       WHERE installation_id = $1 AND repository_id = $2 AND pr_number = 12 AND head_sha = $3`,
      [installA, sharedRepoId, sha]
    );
    assert.equal(dupRuns.rows[0].count, '1');
  } finally {
    await testPool.query('DELETE FROM installations WHERE installation_id IN ($1, $2)', [
      installA,
      installB,
    ]);
  }
});

test('Phase 5 PG Integration: Worker persists findings before Check Run publishing and reuses succeeded agents on retry', async (t) => {
  if (!pgAvailable || !testPool) {
    t.skip(skipReason);
    return;
  }

  await migrateUp(testPool, { logger: { log: () => {}, error: () => {} } });
  const store = new PgReviewStore(testPool);
  const config = makeTestWorkerConfig();
  const installationId = 3003003;
  const repoId = 888002;
  const sha = crypto.createHash('sha1').update(`worker-retry-${Date.now()}`).digest('hex');

  let groqCallCount = 0;
  let shouldFailCheckComplete = true;
  let createdCheckRunCount = 0;
  let completedConclusion: string | undefined;

  const publisher = new CheckRunPublisher({
    registry: new OpenCheckRunRegistry(),
    checksClient: {
      async createCheckRun() {
        createdCheckRunCount++;
        return { id: 7001, htmlUrl: 'https://example.test/checks/7001' };
      },
      async updateCheckRun(params) {
        if (params.status === 'completed') {
          if (shouldFailCheckComplete) {
            throw Object.assign(new Error('Simulated GitHub 502 on complete'), { status: 502 });
          }
          completedConclusion = params.conclusion;
        }
      },
      async listCheckRunsForRef() {
        return createdCheckRunCount > 0
          ? [
              {
                id: 7001,
                name: config.checkRunName,
                status: 'in_progress' as const,
                conclusion: null,
                appId: Number(config.githubAppId),
                externalId: 'ext',
                title: 'CodeSage Review',
                annotationCount: 0,
              },
            ]
          : [];
      },
      async listCheckRunAnnotations() {
        return [];
      },
    },
    config: {
      appId: config.githubAppId,
      checkRunName: config.checkRunName,
      requestTimeoutMs: 5000,
      publishBudgetMs: 10000,
    },
    logger: { log: () => {}, error: () => {} },
  });

  const deps = {
    config,
    reviewStore: store,
    publisher,
    prClient: {
      async fetchPullRequestData() {
        return {
          status: 'ok' as const,
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          repoId,
          title: 'Phase 5 retry test',
          headSha: sha,
          files: [
            {
              filename: 'src/app.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1,0 +1,1 @@\n+const res = db.query(req.body.sql);',
            },
          ],
          hitFileListingCap: false,
          headRepoIsNull: false,
        };
      },
      async getPullRequestHead() {
        return { headSha: sha, state: 'open' as const, merged: false };
      },
    },
    checksClient: {
      async createCheckRun() {
        return { id: 7001, htmlUrl: 'https://example.test/checks/7001' };
      },
      async updateCheckRun() {},
      async listCheckRunsForRef() {
        return [];
      },
      async listCheckRunAnnotations() {
        return [];
      },
    },
    groqClient: {
      async createChatCompletion(params: { messages: Array<{ content: string }> }) {
        groqCallCount++;
        const sys = params.messages[0].content;
        const isSecurity = sys.toLowerCase().includes('security');
        return {
          content: JSON.stringify({
            findings: isSecurity
              ? [
                  {
                    severity: 'high',
                    category: 'security',
                    filename: 'src/app.ts',
                    line: 1,
                    message: 'Unsanitized input passed to db.query.',
                    suggestion: 'Use parameterized queries.',
                    confidence: 'high',
                  },
                ]
              : [],
          }),
          finishReason: 'stop',
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  };

  try {
    const jobPayload = {
      schemaVersion: 1 as const,
      installationId,
      repositoryOwner: 'harshs45',
      repositoryName: 'CodeSage',
      repositoryId: repoId,
      pullRequestNumber: 77,
      headSha: sha,
      deliveryId: 'deliv-retry-1',
    };

    // Attempt 1: Specialists run, consolidated findings persist BEFORE publishing, Check Run update fails transiently
    await assert.rejects(() =>
      executeWorkerReviewJob(
        {
          id: `r_${sha}`,
          data: jobPayload,
          timestamp: Date.now(),
          attemptsMade: 0,
          opts: { attempts: 3 },
          progress: {},
          updateProgress: async () => {},
          moveToDelayed: async () => {},
        },
        'tok-1',
        deps
      )
    );

    const callsAfterAttempt1 = groqCallCount;
    assert.ok(callsAfterAttempt1 >= 1);

    const midRow = await store.getReviewRunByHeadSha({
      installationId,
      repositoryId: repoId,
      pullRequestNumber: 77,
      headSha: sha,
    });
    assert.ok(midRow);
    assert.equal(midRow.status, 'in_progress');
    assert.ok(midRow.findingsPersistedAt);
    assert.equal(midRow.checkRunCompletedAt, null);

    // Attempt 2: publishing now succeeds and succeeded specialists are reused without new Groq calls
    shouldFailCheckComplete = false;
    const finalResult = await executeWorkerReviewJob(
      {
        id: `r_${sha}`,
        data: jobPayload,
        timestamp: Date.now(),
        attemptsMade: 1,
        opts: { attempts: 3 },
        progress: { checkRunId: 7001 },
        updateProgress: async () => {},
        moveToDelayed: async () => {},
      },
      'tok-2',
      deps
    );

    assert.equal(finalResult.status, 'completed');
    assert.equal(finalResult.conclusion, 'neutral');
    assert.equal(completedConclusion, 'neutral');
    assert.equal(groqCallCount, callsAfterAttempt1);

    const endRow = await store.getReviewRunByHeadSha({
      installationId,
      repositoryId: repoId,
      pullRequestNumber: 77,
      headSha: sha,
    });
    assert.ok(endRow);
    assert.equal(endRow.status, 'completed');
    assert.equal(endRow.conclusion, 'neutral');

    // Verify no patch or secret text leaked into PostgreSQL tables
    const allMessages = await testPool.query<{ message: string; suggestion: string }>(
      `SELECT message, suggestion FROM findings WHERE installation_id = $1 AND review_run_id = $2`,
      [installationId, endRow.id]
    );
    assert.equal(allMessages.rows.length, 1);
    assert.doesNotMatch(allMessages.rows[0].message, /gsk_|db\.query\(req\.body\.sql\)/);
  } finally {
    await testPool.query('DELETE FROM installations WHERE installation_id = $1', [installationId]);
  }
});
