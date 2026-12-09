import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCheckOutput } from '../src/checks/checkOutputBuilder';
import { loadApiConfig, loadDatabaseConfig, loadWorkerConfig } from '../src/config';
import { CheckRunPublisher, OpenCheckRunRegistry } from '../src/checks/checkRunPublisher';
import { redactDatabaseUrl } from '../src/db/pool';
import { ReviewPersistenceStore } from '../src/db/reviewRepository';
import { aggregateReviewFindings } from '../src/reviewer/aggregator';
import { executeWorkerReviewJob } from '../src/workerPipeline';
import { ReviewFile, ReviewFinding, ReviewResult } from '../src/types';

test('Phase 5 Aggregation: order-independent deterministic clustering across input permutations with zero AI calls', () => {
  const f1: ReviewFinding = {
    severity: 'high',
    category: 'security',
    filename: 'src/db/query.ts',
    line: 42,
    message: 'Unsanitized user input concatenated into SQL query string.',
    suggestion: 'Use parameterized query placeholders.',
    confidence: 'high',
    agentId: 'security',
    promptVersion: 'security-v1.0.0',
  };
  const f2: ReviewFinding = {
    severity: 'medium',
    category: 'database',
    filename: 'src/db/query.ts',
    line: 43,
    message: 'SQL query string uses unsanitized user input parameter.',
    suggestion: 'Bind user parameters via prepared statement.',
    confidence: 'medium',
    agentId: 'database',
    promptVersion: 'database-v1.0.0',
  };
  const f3: ReviewFinding = {
    severity: 'low',
    category: 'accessibility',
    filename: 'src/ui/Button.tsx',
    line: 18,
    message: 'Interactive button lacks accessible aria-label text.',
    suggestion: 'Add aria-label describing the action.',
    confidence: 'high',
    agentId: 'accessibility',
    promptVersion: 'accessibility-v1.0.0',
  };
  const f4: ReviewFinding = {
    severity: 'medium',
    category: 'performance',
    filename: 'src/db/query.ts',
    line: 42,
    message: 'Quadratic nested loop over large result array causes CPU bottleneck.',
    suggestion: 'Index items in a Map before lookup.',
    confidence: 'high',
    agentId: 'performance',
    promptVersion: 'performance-v1.0.0',
  };

  const permutations: ReviewFinding[][] = [
    [f1, f2, f3, f4],
    [f4, f3, f2, f1],
    [f2, f4, f1, f3],
    [f3, f1, f4, f2],
  ];

  const baseline = aggregateReviewFindings({
    anchored: permutations[0],
    unanchored: [],
  });

  // SQL findings from security & database merge (same line region + high semantic overlap),
  // while distinct performance issue on the same line and accessibility issue on another file stay separate.
  assert.equal(baseline.findings.length, 3);
  assert.equal(baseline.metadata.rawFindingsCount, 4);
  assert.equal(baseline.metadata.consolidatedFindingsCount, 3);

  const sqlFinding = baseline.findings.find((f) => f.category === 'security');
  assert.ok(sqlFinding);
  assert.equal(sqlFinding.agreementCount, 2);
  assert.equal(sqlFinding.sources?.length, 2);
  assert.deepEqual(
    sqlFinding.sources?.map((s) => s.agentId),
    ['security', 'database']
  );

  for (const perm of permutations.slice(1)) {
    const res = aggregateReviewFindings({ anchored: perm, unanchored: [] });
    assert.deepEqual(res, baseline);
  }
});

test('Phase 5 Aggregation: conservative confidence, conflict markers, and post-merge file/line revalidation', () => {
  const files: ReviewFile[] = [
    {
      filename: 'src/auth.ts',
      status: 'modified',
      additions: 2,
      deletions: 0,
      changes: 2,
      patch: '@@ -10,0 +11,2 @@\n+const token = req.query.token;\n+log(token);',
    },
  ];

  const anchored: ReviewFinding[] = [
    {
      severity: 'critical',
      category: 'security',
      filename: 'src/auth.ts',
      line: 11,
      message: 'Token accepted from URL query string exposes credentials in server logs.',
      suggestion: 'Read bearer tokens from Authorization header and disable query token parsing.',
      confidence: 'high',
      agentId: 'security',
      promptVersion: 'security-v1.0.0',
    },
    {
      severity: 'low',
      category: 'maintainability',
      filename: 'src/auth.ts',
      line: 11,
      message: 'Token parsed from URL query string should be kept simple.',
      suggestion: 'Always use req.query.token helper for query parsing.',
      confidence: 'low',
      agentId: 'code-quality',
      promptVersion: 'code-quality-v1.0.0',
    },
    // Line 99 is NOT in the added lines (+11, +12), so revalidation demotes it to unanchored
    {
      severity: 'medium',
      category: 'bug',
      filename: 'src/auth.ts',
      line: 99,
      message: 'Null dereference when session expires.',
      suggestion: 'Guard session object.',
      confidence: 'low',
      agentId: 'logic-bug',
      promptVersion: 'logic-bug-v1.0.0',
    },
    // Invented filename is dropped and recorded in filtered audit
    {
      severity: 'high',
      category: 'security',
      filename: 'src/nonexistent.ts',
      line: 5,
      message: 'Invented finding on file not in PR.',
      suggestion: 'Remove.',
      confidence: 'high',
      agentId: 'security',
      promptVersion: 'security-v1.0.0',
    },
  ];

  const output = aggregateReviewFindings({
    anchored,
    unanchored: [],
    reviewFiles: files,
  });

  assert.equal(output.metadata.droppedInvalidFileCount, 1);
  assert.equal(output.metadata.revalidatedToUnanchoredCount, 1);
  assert.equal(output.metadata.conflictCount, 1);
  assert.equal(output.metadata.filteredOutCount, 1);

  // Demoted invalid-line finding moved cleanly to unanchored
  assert.equal(output.unanchored.length, 1);
  assert.equal(output.unanchored[0].line, null);

  // Conflicting sources stay conservatively bounded at 'low' (never inflated)
  assert.equal(output.findings.length, 1);
  const consolidated = output.findings[0];
  assert.equal(consolidated.severity, 'critical');
  assert.equal(consolidated.confidence, 'low');
  assert.equal(consolidated.hasConflict, true);
  assert.ok(consolidated.conflictNote && consolidated.conflictNote.length > 0);
  assert.equal(consolidated.agreementCount, 2);

  // Threshold filtering drops low-confidence findings with explicit audit record
  const filteredOutput = aggregateReviewFindings({
    anchored,
    unanchored: [],
    reviewFiles: files,
    minConfidence: 'medium',
  });
  assert.equal(filteredOutput.unanchored.length, 0);
  assert.equal(filteredOutput.metadata.filteredOutCount, 3);
  assert.ok(
    filteredOutput.metadata.filteredFindings.some(
      (f) => f.reason === 'below_confidence_threshold'
    )
  );

  // Build Check Run output surfaces multi-agent attribution & conflict notice cleanly
  const reviewResult: Extract<ReviewResult, { status: 'success' }> = {
    status: 'success',
    headSha: 'a'.repeat(40),
    findings: output.findings,
    unanchored: output.unanchored,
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
    aggregation: output.metadata,
  };
  const checkOut = buildCheckOutput(reviewResult, {
    headSha: 'a'.repeat(40),
    model: 'openai/gpt-oss-120b',
    durationMs: 1200,
  });
  assert.equal(checkOut.conclusion, 'failure');
  assert.match(checkOut.summary, /\[security\+code-quality\]/);
  assert.match(checkOut.summary, /\[conflict\]/);
});

test('Phase 5 Config & Redaction: API requires no DATABASE_URL, worker DB is optional, credentials redact cleanly', () => {
  const apiCfg = loadApiConfig({
    GITHUB_WEBHOOK_SECRET: 'whsec_test',
    GITHUB_APP_ID: '12345',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  assert.equal('database' in apiCfg, false);

  const workerWithoutDb = loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  assert.equal(workerWithoutDb.database, undefined);

  const workerWithDb = loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
    DATABASE_URL: 'postgresql://codesage:super_secret_pw@127.0.0.1:5432/codesage',
  });
  assert.ok(workerWithDb.database);
  assert.equal(
    redactDatabaseUrl(workerWithDb.database.databaseUrl),
    'postgresql://***:***@127.0.0.1:5432/codesage'
  );

  assert.throws(
    () =>
      loadDatabaseConfig(
        { DATABASE_URL: 'mysql://user:secret_pass_value@localhost:3306/db' },
        { requireDatabaseUrl: true }
      ),
    (err: Error) => {
      assert.doesNotMatch(err.message, /secret_pass_value/);
      return true;
    }
  );
});

test('Phase 5 Worker Persistence Order: persists consolidated results BEFORE Check Run completion and aborts publish if persistence fails', async () => {
  const cfg = loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  const sha = 'b'.repeat(40);
  const events: string[] = [];
  let shouldFailPersist = false;

  const mockStore: ReviewPersistenceStore = {
    async upsertReviewRunStart() {
      events.push('db:start');
      return { reviewRunId: 'run-uuid-1', status: 'in_progress', succeededAgents: {} };
    },
    async persistReviewResultsBeforePublish() {
      if (shouldFailPersist) {
        events.push('db:persist_failed');
        throw new Error('Transient DB write failure');
      }
      events.push('db:persisted');
    },
    async markReviewRunPublished() {
      events.push('db:published');
    },
    async markReviewRunTerminal(input) {
      events.push(`db:terminal:${input.status}`);
    },
  };

  const publisher = new CheckRunPublisher({
    registry: new OpenCheckRunRegistry(),
    checksClient: {
      async createCheckRun() {
        events.push('gh:create_check_run');
        return { id: 4242, htmlUrl: 'https://example.test/4242' };
      },
      async updateCheckRun(params) {
        events.push(`gh:update_${params.status}`);
      },
      async listCheckRunsForRef() {
        return [];
      },
      async listCheckRunAnnotations() {
        return [];
      },
    },
    config: {
      appId: cfg.githubAppId,
      checkRunName: cfg.checkRunName,
      requestTimeoutMs: 5000,
      publishBudgetMs: 10000,
    },
    logger: { log: () => {}, error: () => {} },
  });

  const makeDeps = () => ({
    config: cfg,
    reviewStore: mockStore,
    publisher,
    prClient: {
      async fetchPullRequestData() {
        return {
          status: 'ok' as const,
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          repoId: 123,
          title: 'Test',
          headSha: sha,
          files: [
            {
              filename: 'src/demo.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1,0 +1,1 @@\n+export const x = 1;',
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
        return { id: 4242, htmlUrl: 'https://example.test/4242' };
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
      async createChatCompletion() {
        return {
          content: JSON.stringify({ findings: [] }),
          finishReason: 'stop',
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  });

  await executeWorkerReviewJob(
    {
      id: `r_${sha}`,
      data: {
        schemaVersion: 1 as const,
        installationId: 10,
        repositoryOwner: 'harshs45',
        repositoryName: 'CodeSage',
        repositoryId: 123,
        pullRequestNumber: 5,
        headSha: sha,
        deliveryId: 'd-order-1',
      },
      timestamp: Date.now(),
      attemptsMade: 0,
      opts: { attempts: 3 },
      progress: {},
      updateProgress: async () => {},
      moveToDelayed: async () => {},
    },
    'tok',
    makeDeps()
  );

  const persistIdx = events.indexOf('db:persisted');
  const ghCompleteIdx = events.indexOf('gh:update_completed');
  assert.ok(persistIdx !== -1 && ghCompleteIdx !== -1);
  assert.ok(persistIdx < ghCompleteIdx);
  assert.ok(events.includes('db:published'));

  // Failure during persistReviewResultsBeforePublish prevents Check Run completion on non-final retry
  events.length = 0;
  shouldFailPersist = true;
  await assert.rejects(() =>
    executeWorkerReviewJob(
      {
        id: `r_${sha}`,
        data: {
          schemaVersion: 1 as const,
          installationId: 10,
          repositoryOwner: 'harshs45',
          repositoryName: 'CodeSage',
          repositoryId: 123,
          pullRequestNumber: 5,
          headSha: sha,
          deliveryId: 'd-order-2',
        },
        timestamp: Date.now(),
        attemptsMade: 0,
        opts: { attempts: 3 },
        progress: {},
        updateProgress: async () => {},
        moveToDelayed: async () => {},
      },
      'tok',
      makeDeps()
    )
  );
  assert.equal(events.includes('gh:update_completed'), false);
  assert.equal(events.includes('db:persist_failed'), true);
});

test('Phase 5 CheckRunPublisher Retry Recovery: failed Check Run completion releases completion claim so retry completes cleanly', async () => {
  const cfg = loadWorkerConfig({
    GITHUB_APP_ID: '12345',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });
  const sha = 'c'.repeat(40);
  let shouldFailComplete = true;
  let createdCount = 0;
  let completedConclusion: string | undefined;

  const publisher = new CheckRunPublisher({
    registry: new OpenCheckRunRegistry(),
    checksClient: {
      async createCheckRun() {
        createdCount++;
        return { id: 8100, htmlUrl: 'https://example.test/8100' };
      },
      async updateCheckRun(params) {
        if (params.status === 'completed') {
          if (shouldFailComplete) {
            throw Object.assign(new Error('Simulated GitHub 502 on complete'), { status: 502 });
          }
          completedConclusion = params.conclusion;
        }
      },
      async listCheckRunsForRef() {
        return createdCount > 0
          ? [
              {
                id: 8100,
                name: cfg.checkRunName,
                status: 'in_progress' as const,
                conclusion: null,
                appId: Number(cfg.githubAppId),
                externalId: 'ext',
                title: 'Review in progress',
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
      appId: cfg.githubAppId,
      checkRunName: cfg.checkRunName,
      requestTimeoutMs: 5000,
      publishBudgetMs: 10000,
      sleepFn: async () => {},
    },
    logger: { log: () => {}, error: () => {} },
  });

  const deps = {
    config: cfg,
    publisher,
    prClient: {
      async fetchPullRequestData() {
        return {
          status: 'ok' as const,
          resolvedOwner: 'harshs45',
          resolvedRepo: 'CodeSage',
          repoId: 123,
          title: 'Retry recovery test',
          headSha: sha,
          files: [
            {
              filename: 'src/app.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              changes: 1,
              patch: '@@ -1,0 +1,1 @@\n+const x = db.query(userInput);',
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
        return { id: 8100, htmlUrl: 'https://example.test/8100' };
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
        const isSecurity = params.messages[0].content.toLowerCase().includes('security');
        return {
          content: JSON.stringify({
            findings: isSecurity
              ? [
                  {
                    severity: 'high',
                    category: 'security',
                    filename: 'src/app.ts',
                    line: 1,
                    message: 'Unsanitized input in query.',
                    suggestion: 'Use parameterized query.',
                    confidence: 'high',
                  },
                ]
              : [],
          }),
          finishReason: 'stop',
          usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
        };
      },
    },
    logger: { log: () => {}, error: () => {} },
  };

  const payload = {
    schemaVersion: 1 as const,
    installationId: 10,
    repositoryOwner: 'harshs45',
    repositoryName: 'CodeSage',
    repositoryId: 123,
    pullRequestNumber: 9,
    headSha: sha,
    deliveryId: 'd-retry-complete-1',
  };

  await assert.rejects(() =>
    executeWorkerReviewJob(
      {
        id: `r_${sha}`,
        data: payload,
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
  assert.equal(completedConclusion, undefined);

  shouldFailComplete = false;
  const secondResult = await executeWorkerReviewJob(
    {
      id: `r_${sha}`,
      data: payload,
      timestamp: Date.now(),
      attemptsMade: 1,
      opts: { attempts: 3 },
      progress: { checkRunId: 8100 },
      updateProgress: async () => {},
      moveToDelayed: async () => {},
    },
    'tok-2',
    deps
  );

  assert.equal(secondResult.status, 'completed');
  assert.equal(secondResult.conclusion, 'neutral');
  assert.equal(completedConclusion, 'neutral');
});
