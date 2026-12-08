import test from 'node:test';
import assert from 'node:assert/strict';
import { InternalServerError, RateLimitError } from 'groq-sdk';
import { buildCheckOutput } from '../src/checks/checkOutputBuilder';
import {
  EVALUATION_CORPUS_CASES,
  EVALUATION_CORPUS_VERSION,
} from '../src/eval/corpus';
import { runEvaluationCorpus } from '../src/eval/runner';
import { formatReviewLogBlock } from '../src/logging/reviewLogger';
import { getSpecialistAgents } from '../src/reviewer/agents';
import { executeBatchWithRetry, parseRateLimitResetMs } from '../src/reviewer/baseReviewer';
import { ReviewBudgetTracker } from '../src/reviewer/budgetPlanner';
import { createGlobalModelLimiter } from '../src/reviewer/concurrencyLimiter';
import { routeFilesForAgent } from '../src/reviewer/fileRouter';
import {
  mergeAgentFindings,
  ReviewAgentConfig,
  runPullRequestReview,
} from '../src/reviewer/reviewAgent';
import { AgentId, ReviewFile, ReviewFinding, ReviewInput } from '../src/types';

function makePhase3Config(overrides: Partial<ReviewAgentConfig> = {}): ReviewAgentConfig {
  return {
    model: 'test-model',
    useJsonMode: true,
    maxFilesPerReview: 30,
    maxCharsPerPatch: 12000,
    maxTotalCharsPerReview: 60000,
    maxUserPromptCharsPerRequest: 10000,
    maxFilesPerRequest: 6,
    maxRequestsPerReview: 12,
    maxConcurrentModelCalls: 2,
    maxReviewTokenBudget: 24000,
    maxReviewCostUsd: 0.25,
    modelInputCostPer1MTokens: 0.15,
    modelOutputCostPer1MTokens: 0.6,
    maxModelOutputTokens: 4096,
    requestTimeoutMs: 5000,
    reviewDeadlineMs: 30000,
    sleepFn: async () => {},
    randomFn: () => 0,
    ...overrides,
  };
}

function detectAgentIdFromPrompt(systemPrompt: string): AgentId {
  if (systemPrompt.includes('Security Specialist')) return 'security';
  if (systemPrompt.includes('Logic & Bug Specialist')) return 'logic-bug';
  if (systemPrompt.includes('Database Specialist')) return 'database';
  if (systemPrompt.includes('Accessibility Specialist')) return 'accessibility';
  if (systemPrompt.includes('Performance Specialist')) return 'performance';
  return 'code-quality';
}

test('Phase 3: Defines six distinct specialists with shared safety rules, prompt versions, and ownership boundaries', () => {
  const agents = getSpecialistAgents();
  assert.equal(agents.length, 6);
  const ids = agents.map((a) => a.id);
  assert.deepEqual(ids, [
    'security',
    'logic-bug',
    'database',
    'accessibility',
    'performance',
    'code-quality',
  ]);

  const versions = new Set<string>();
  for (const agent of agents) {
    assert.ok(agent.promptVersion.length > 0);
    versions.add(agent.promptVersion);
    assert.ok(agent.systemPrompt.includes('UNTRUSTED DATA'));
    assert.ok(agent.systemPrompt.includes('first 4 characters'));
    assert.ok(agent.systemPrompt.includes('OWNERSHIP BOUNDARIES'));
  }
  assert.equal(versions.size, 6);

  const byId = new Map(agents.map((a) => [a.id, a]));
  assert.ok(byId.get('security')!.systemPrompt.includes('You OWN SQL injection'));
  assert.ok(byId.get('database')!.systemPrompt.includes('Security strictly owns SQL injection'));
  assert.ok(byId.get('performance')!.systemPrompt.includes('Database owns those'));
  assert.ok(byId.get('accessibility')!.systemPrompt.includes('accessibility semantics'));
  assert.ok(byId.get('accessibility')!.systemPrompt.includes('keyboard support'));
});

test('Phase 3: File routing isolates DB/Accessibility files and marks irrelevant agents not_applicable', async () => {
  const mdOnly: ReviewFile[] = [
    { filename: 'README.md', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' },
  ];
  const plainTsOnly: ReviewFile[] = [
    { filename: 'src/service.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' },
  ];
  const sqlFile: ReviewFile[] = [
    { filename: 'migrations/001_init.sql', status: 'added', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+CREATE TABLE users(id INT);' },
  ];
  const uiFiles: ReviewFile[] = [
    { filename: 'src/components/Button.tsx', status: 'added', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+export const B = () => <div onClick={() => {}} />;' },
    { filename: 'public/index.html', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n <html>\n+<input type="text">' },
  ];

  assert.equal(routeFilesForAgent('database', mdOnly).length, 0);
  assert.equal(routeFilesForAgent('accessibility', mdOnly).length, 0);
  assert.equal(routeFilesForAgent('database', plainTsOnly).length, 0);
  assert.equal(routeFilesForAgent('accessibility', plainTsOnly).length, 0);
  assert.equal(routeFilesForAgent('security', plainTsOnly).length, 1);
  assert.equal(routeFilesForAgent('logic-bug', plainTsOnly).length, 1);
  assert.equal(routeFilesForAgent('database', sqlFile).length, 1);
  assert.equal(routeFilesForAgent('accessibility', uiFiles).length, 2);

  const calledAgents: AgentId[] = [];
  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 201,
      title: 'Plain TS only',
      files: plainTsOnly,
    },
    {
      headSha: 'sha-routing',
      config: makePhase3Config(),
      client: {
        async createChatCompletion(params) {
          calledAgents.push(detectAgentIdFromPrompt(params.messages[0].content));
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
            content: '{"findings":[]}',
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;
  assert.equal(calledAgents.includes('database'), false);
  assert.equal(calledAgents.includes('accessibility'), false);
  const reportById = new Map(res.agentReports?.map((r) => [r.agentId, r]));
  assert.equal(reportById.get('database')?.status, 'not_applicable');
  assert.equal(reportById.get('accessibility')?.status, 'not_applicable');
  assert.equal(res.coverage.status, 'FULL');
});

test('Phase 3: Global concurrency limiter caps simultaneous model calls at <= 2 across concurrent PR reviews', async () => {
  const sharedLimiter = createGlobalModelLimiter(2);
  let activeModelCalls = 0;
  let maxObservedConcurrent = 0;

  const mixedFiles: ReviewFile[] = [
    { filename: 'src/db/repo.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' },
    { filename: 'src/ui/Card.tsx', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' },
  ];

  const client = {
    async createChatCompletion() {
      activeModelCalls++;
      if (activeModelCalls > maxObservedConcurrent) {
        maxObservedConcurrent = activeModelCalls;
      }
      await new Promise((r) => setTimeout(r, 25));
      activeModelCalls--;
      return {
        finishReason: 'stop',
        usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
        content: '{"findings":[]}',
      };
    },
  };

  const [pr1, pr2] = await Promise.all([
    runPullRequestReview(
      { owner: 'o', repo: 'r', pull_number: 1, title: 'PR1', files: mixedFiles },
      { headSha: 'sha-1', config: makePhase3Config(), client, modelLimiter: sharedLimiter }
    ),
    runPullRequestReview(
      { owner: 'o', repo: 'r', pull_number: 2, title: 'PR2', files: mixedFiles },
      { headSha: 'sha-2', config: makePhase3Config(), client, modelLimiter: sharedLimiter }
    ),
  ]);

  assert.equal(pr1.status, 'success');
  assert.equal(pr2.status, 'success');
  assert.ok(maxObservedConcurrent <= 2);
  assert.equal(maxObservedConcurrent, 2);
  assert.equal(sharedLimiter.getActiveCount(), 0);
});

test('Phase 3: Enforces pre-dispatch token/cost budget, skips lower-priority agents, and marks PARTIAL coverage', async () => {
  const mixedFiles: ReviewFile[] = [
    {
      filename: 'src/db/users.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@ -1 +1,2 @@\n const a = 1;\n+const x = "${'a'.repeat(1200)}";`,
    },
    {
      filename: 'src/ui/Form.tsx',
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@ -1 +1,2 @@\n const b = 1;\n+const y = "${'b'.repeat(1200)}";`,
    },
  ];

  const dispatched: AgentId[] = [];
  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 202,
      title: 'Budget cap test',
      files: mixedFiles,
    },
    {
      headSha: 'sha-budget',
      // Small enough for ~2 agents (~1,600-2,000 tokens each) but forces skipping remaining agents
      config: makePhase3Config({ maxReviewTokenBudget: 4200 }),
      client: {
        async createChatCompletion(params) {
          const id = detectAgentIdFromPrompt(params.messages[0].content);
          dispatched.push(id);
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 1200, completion_tokens: 80, total_tokens: 1280 },
            content: JSON.stringify({
              findings:
                id === 'security'
                  ? [
                      {
                        severity: 'high',
                        category: 'security',
                        filename: 'src/db/users.ts',
                        line: 2,
                        message: 'Potential unsafe input in query.',
                        suggestion: 'Validate query parameters.',
                        confidence: 'high',
                      },
                    ]
                  : [],
            }),
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;
  assert.ok(dispatched.includes('security'));
  assert.ok((res.budget?.agentsSkippedByBudget.length ?? 0) >= 1);
  assert.equal(res.coverage.status, 'PARTIAL');
  assert.ok(res.coverage.reasons.some((r) => r.includes('budget')));
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].agentId, 'security');
});

test('Phase 3: Visible partial agent failure keeps successful findings and total failure fails cleanly', async () => {
  const input: ReviewInput = {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pull_number: 203,
    title: 'Partial failure test',
    files: [
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ -1 +1,2 @@\n const x = 1;\n+const y = req.body.token;',
      },
    ],
  };

  // 1. One agent fails after 503 retries while others succeed -> PARTIAL coverage + failed agent listed
  const partialRes = await runPullRequestReview(input, {
    headSha: 'sha-partial-agent',
    config: makePhase3Config(),
    client: {
      async createChatCompletion(params) {
        const id = detectAgentIdFromPrompt(params.messages[0].content);
        if (id === 'logic-bug') {
          throw new InternalServerError(503, {}, 'unavailable', new Headers());
        }
        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 },
          content: JSON.stringify({
            findings:
              id === 'security'
                ? [
                    {
                      severity: 'medium',
                      category: 'security',
                      filename: 'src/app.ts',
                      line: 2,
                      message: 'Token read without validation.',
                      suggestion: 'Validate token.',
                      confidence: 'medium',
                    },
                  ]
                : [],
          }),
        };
      },
    },
  });

  assert.equal(partialRes.status, 'success');
  if (partialRes.status !== 'success') return;
  assert.equal(partialRes.coverage.status, 'PARTIAL');
  assert.equal(partialRes.coverage.agentsFailed, 1);
  assert.equal(partialRes.findings.length, 1);
  assert.equal(partialRes.findings[0].agentId, 'security');

  const failedReport = partialRes.agentReports?.find((r) => r.agentId === 'logic-bug');
  assert.equal(failedReport?.status, 'failed');

  const checkOut = buildCheckOutput(partialRes, {
    headSha: 'sha-partial-agent',
    model: 'test-model',
    durationMs: 1200,
  });
  assert.equal(checkOut.conclusion, 'failure');
  assert.ok(checkOut.title.includes('(PARTIAL COVERAGE)'));
  assert.ok(checkOut.summary.includes('### Specialist Agents'));
  assert.ok(checkOut.summary.includes('`logic-bug`') && checkOut.summary.includes('**FAILED**'));
  assert.equal(checkOut.annotations.length, 1);
  assert.ok(checkOut.annotations[0].title.includes('\\[security\\]'));

  const logBlock = formatReviewLogBlock(partialRes, {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pullNumber: 203,
    headSha: 'sha-partial-agent',
    deliveryId: 'd-p3-partial',
    durationMs: 1200,
  });
  assert.ok(logBlock.includes('Agents:'));
  assert.ok(logBlock.includes('logic-bug(logic-bug-v1.0.0)=failed'));

  // 2. All dispatched agents fail -> REVIEW FAILED (never treated as zero findings)
  const totalFailRes = await runPullRequestReview(input, {
    headSha: 'sha-all-fail',
    config: makePhase3Config(),
    client: {
      async createChatCompletion() {
        throw new InternalServerError(503, {}, 'all down', new Headers());
      },
    },
  });
  assert.equal(totalFailRes.status, 'failed');
  if (totalFailRes.status === 'failed') {
    assert.equal(totalFailRes.errorCode, 'PROVIDER_ERROR');
  }
});

test('Phase 3: Basic interim merge deduplicates exact duplicates while preserving agent provenance and distinct findings', () => {
  const raw: ReviewFinding[] = [
    {
      severity: 'medium',
      category: 'bug',
      filename: 'src/a.ts',
      line: 10,
      message: 'Possible null dereference on user.',
      suggestion: 'Check user before access.',
      confidence: 'medium',
      agentId: 'logic-bug',
      promptVersion: 'logic-bug-v1.0.0',
    },
    {
      severity: 'high',
      category: 'security',
      filename: 'src/a.ts',
      line: 10,
      message: '  Possible   null dereference on user. ',
      suggestion: 'Check user and fail closed.',
      confidence: 'high',
      agentId: 'security',
      promptVersion: 'security-v1.0.0',
    },
    {
      severity: 'low',
      category: 'maintainability',
      filename: 'src/a.ts',
      line: 10,
      message: 'Extract validation helper for readability.',
      suggestion: 'Create validateUser().',
      confidence: 'high',
      agentId: 'code-quality',
      promptVersion: 'code-quality-v1.0.0',
    },
  ];

  const merged = mergeAgentFindings(raw, false);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].agentId, 'security');
  assert.equal(merged[0].severity, 'high');
  assert.equal(merged[1].agentId, 'code-quality');
});

test('Phase 3: Versioned evaluation corpus validates seeded defects per specialist and out-of-lane quietness', async () => {
  assert.ok(EVALUATION_CORPUS_VERSION.startsWith('v'));
  assert.ok(EVALUATION_CORPUS_CASES.length >= 8);

  const summary = await runEvaluationCorpus({
    config: makePhase3Config(),
    client: {
      async createChatCompletion(params) {
        const agentId = detectAgentIdFromPrompt(params.messages[0].content);
        const prompt = params.messages[1].content;
        const findings: Array<Record<string, unknown>> = [];

        if (agentId === 'security') {
          if (prompt.includes('SELECT * FROM users WHERE email')) {
            findings.push({
              severity: 'critical',
              category: 'security',
              filename: 'src/db/users.ts',
              line: 11,
              message: 'SQL injection via interpolated email literal.',
              suggestion: 'Use parameterized query placeholder.',
              confidence: 'high',
            });
          }
          if (prompt.includes('dangerouslySetInnerHTML')) {
            findings.push({
              severity: 'high',
              category: 'security',
              filename: 'src/web/profile.tsx',
              line: 6,
              message: 'Reflected XSS via dangerouslySetInnerHTML.',
              suggestion: 'Sanitize HTML or render text safely.',
              confidence: 'high',
            });
          }
          if (prompt.includes('if (bypass) return true')) {
            findings.push({
              severity: 'critical',
              category: 'security',
              filename: 'src/auth/admin.ts',
              line: 11,
              message: 'Broken authorization check allows admin bypass.',
              suggestion: 'Remove bypass flag and verify session role.',
              confidence: 'high',
            });
          }
        } else if (agentId === 'logic-bug') {
          if (prompt.includes('return a / b')) {
            findings.push({
              severity: 'high',
              category: 'logic',
              filename: 'src/calc.py',
              line: null,
              message: 'Division by zero when b == 0.',
              suggestion: 'Guard against b == 0 before dividing.',
              confidence: 'high',
            });
          }
        } else if (agentId === 'performance') {
          if (prompt.includes('allowed.some((a) => a === item)')) {
            findings.push({
              severity: 'medium',
              category: 'performance',
              filename: 'src/search/match.ts',
              line: 3,
              message: 'O(n^2) linear scan inside filter loop.',
              suggestion: 'Convert allowed to a Set before filtering.',
              confidence: 'high',
            });
          }
        } else if (agentId === 'code-quality') {
          if (prompt.includes('calcExportTotal')) {
            findings.push({
              severity: 'medium',
              category: 'maintainability',
              filename: 'src/billing/invoice.ts',
              line: 5,
              message: 'Duplicated tax calculation between calcDomesticTotal and calcExportTotal.',
              suggestion: 'Extract shared helper function.',
              confidence: 'high',
            });
          }
        } else if (agentId === 'database') {
          if (prompt.includes('ADD COLUMN account_id BIGINT NOT NULL')) {
            findings.push(
              {
                severity: 'high',
                category: 'database',
                filename: 'migrations/002_orders.sql',
                line: 1,
                message: 'Adding NOT NULL column without default fails or locks non-empty table.',
                suggestion: 'Add column nullable or with default, backfill, then constrain.',
                confidence: 'high',
              },
              {
                severity: 'medium',
                category: 'database',
                filename: 'migrations/002_orders.sql',
                line: 2,
                message: 'Missing index on filtered orders(account_id) column.',
                suggestion: 'CREATE INDEX CONCURRENTLY idx_orders_account_id ON orders(account_id);',
                confidence: 'high',
              }
            );
          }
        } else if (agentId === 'accessibility') {
          if (prompt.includes('<input type="email" />')) {
            findings.push(
              {
                severity: 'medium',
                category: 'accessibility',
                filename: 'src/components/LoginModal.tsx',
                line: 3,
                message: 'Form input is missing an associated label.',
                suggestion: 'Associate a <label htmlFor=...> or aria-label.',
                confidence: 'high',
              },
              {
                severity: 'medium',
                category: 'accessibility',
                filename: 'src/components/LoginModal.tsx',
                line: 4,
                message: 'Clickable div is not keyboard accessible.',
                suggestion: 'Use a native <button type="button"> element.',
                confidence: 'high',
              }
            );
          }
        }

        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
          content: JSON.stringify({ findings }),
        };
      },
    },
  });

  assert.equal(summary.corpusVersion, EVALUATION_CORPUS_VERSION);
  assert.equal(summary.passedCases, summary.totalCases);
  assert.equal(summary.matchedExpectedFindings, summary.totalExpectedFindings);
  assert.equal(summary.totalUnexpectedFindings, 0);
  assert.equal(Object.keys(summary.promptVersions).length, 6);
});

test('Phase 3 regression: Parses Groq duration headers, activates shared 429 cooldown, emits sanitized retry logs, and does not bill 429 rejections', async () => {
  assert.equal(parseRateLimitResetMs({ 'x-ratelimit-reset-tokens': '12.5s' }), 12500);
  assert.equal(parseRateLimitResetMs({ 'x-ratelimit-reset-tokens': '1m5s' }), 65000);
  assert.equal(parseRateLimitResetMs({ 'x-ratelimit-reset-requests': '450ms' }), 450);
  assert.equal(
    parseRateLimitResetMs({
      'retry-after': '2',
      'x-ratelimit-reset-tokens': '15s',
    }),
    15000
  );

  let fakeNow = 1000;
  const slept: number[] = [];
  const logs: string[] = [];
  const errors: string[] = [];
  const limiter = createGlobalModelLimiter(2, {
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      slept.push(ms);
      fakeNow += ms;
    },
    logger: { log: (m) => logs.push(m) },
  });

  let secFailedOnce = false;
  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 301,
      title: '429 cooldown regression',
      files: [
        {
          filename: 'src/app.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1,2 @@\n const a = 1;\n+const secretNeedle = "not_in_logs";',
        },
      ],
    },
    {
      headSha: 'sha-429-cooldown',
      modelLimiter: limiter,
      config: makePhase3Config({
        agentIds: ['security', 'logic-bug'],
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
          slept.push(ms);
          fakeNow += ms;
        },
        logger: {
          log: (m) => logs.push(m),
          error: (m) => errors.push(m),
        },
      }),
      client: {
        async createChatCompletion(params) {
          const agent = detectAgentIdFromPrompt(params.messages[0].content);
          if (agent === 'security' && !secFailedOnce) {
            secFailedOnce = true;
            throw new RateLimitError(
              429,
              { error: { message: 'rate limit' } },
              'rate limit',
              new Headers({ 'x-ratelimit-reset-tokens': '3s' })
            );
          }
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 200, completion_tokens: 25, total_tokens: 225 },
            content: '{"findings":[]}',
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;
  assert.equal(res.coverage.status, 'FULL');
  // Rejected 429 must not inflate consumed tokens: 2 successful calls * 225 = 450
  assert.equal(res.budget?.tokensConsumed, 450);
  assert.ok(slept.some((ms) => ms >= 3000));
  assert.ok(logs.some((l) => l.includes('ModelLimiter cooldown activated: waitMs=3000')));
  assert.ok(logs.some((l) => l.includes('Groq retry scheduled:') && l.includes('errorCode=RATE_LIMITED')));
  assert.equal(logs.some((l) => l.includes('secretNeedle')), false);
  assert.equal(errors.length, 0);
});

test('Phase 3 regression: Fair per-agent reservations prevent earlier overruns and 429 retries from starving pending code-quality', async () => {
  // Unit-check reservation isolation directly on ReviewBudgetTracker
  const reserved = new Map<AgentId, number>([
    ['security', 2000],
    ['code-quality', 2000],
  ]);
  const tracker = new ReviewBudgetTracker({
    tokenCap: 4500, // headroom = 500
    pricing: { inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 },
    reservedByAgent: reserved,
  });
  // Security tries a call requiring 2600 (> its 2000 reserve + 500 headroom) -> blocked so code-quality's 2000 stays safe!
  assert.equal(tracker.canAffordCall('security', 2100, 500), false);
  assert.equal(tracker.canAffordCall('code-quality', 1500, 500), true);
  // Security uses only 1400 and releases unused 600 back into headroom
  tracker.recordAttempt('security', 1200, 200);
  assert.equal(tracker.releaseUnusedReserve('security'), 600);
  assert.equal(tracker.getRemainingHeadroom(), 1100);
  assert.equal(tracker.canAffordCall('code-quality', 1500, 500), true);

  // Full orchestrator check: 3 agents fit pre-dispatch; security uses headroom + logic-bug retries 429; code-quality still runs
  let logic429Once = false;
  const ranAgents: AgentId[] = [];
  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 302,
      title: 'Fair budget test',
      files: [
        {
          filename: 'src/demo.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1,2 @@\n const x = 1;\n+const y = 2;',
        },
      ],
    },
    {
      headSha: 'sha-fair-budget',
      config: makePhase3Config({
        agentIds: ['security', 'logic-bug', 'code-quality'],
        // ~1700 est per agent -> ~5100 total est -> fits 6200 cap with ~1100 headroom
        maxReviewTokenBudget: 6200,
      }),
      client: {
        async createChatCompletion(params) {
          const agent = detectAgentIdFromPrompt(params.messages[0].content);
          if (agent === 'logic-bug' && !logic429Once) {
            logic429Once = true;
            throw new RateLimitError(
              429,
              { error: { message: 'rate limit' } },
              'rate limit',
              new Headers({ 'retry-after': '1' })
            );
          }
          ranAgents.push(agent);
          const completion = agent === 'security' ? 1400 : 200;
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 700, completion_tokens: completion, total_tokens: 700 + completion },
            content: '{"findings":[]}',
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;
  assert.ok(ranAgents.includes('code-quality'));
  const cqReport = res.agentReports?.find((r) => r.agentId === 'code-quality');
  assert.equal(cqReport?.status, 'succeeded');
  assert.ok((res.budget?.tokensConsumed ?? 0) <= 6200);
});

test('Phase 3 regression: Mid-run budget skip deduplicates skippedFiles records and reports concurrency telemetry', async () => {
  // With 3 agents and concurrency 2, security finishes first using extra completion tokens so queued code-quality skips mid-run
  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 303,
      title: 'Mid-run skip dedupe & telemetry',
      files: [
        {
          filename: 'src/file1.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
        },
      ],
    },
    {
      headSha: 'sha-midrun-skip',
      config: makePhase3Config({
        agentIds: ['security', 'logic-bug', 'code-quality'],
        // 3 agents (~1650 each => ~4950 total est) fit inside 5600 pre-dispatch
        maxReviewTokenBudget: 5600,
        maxConcurrentModelCalls: 2,
      }),
      client: {
        async createChatCompletion(params) {
          const agent = detectAgentIdFromPrompt(params.messages[0].content);
          if (agent === 'security') {
            // Security finishes immediately consuming 3900 tokens, leaving too little for queued code-quality
            return {
              finishReason: 'stop',
              usage: { prompt_tokens: 700, completion_tokens: 3200, total_tokens: 3900 },
              content: '{"findings":[]}',
            };
          }
          if (agent === 'logic-bug') {
            await new Promise((r) => setTimeout(r, 25));
          }
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 700, completion_tokens: 50, total_tokens: 750 },
            content: '{"findings":[]}',
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;
  assert.equal(res.coverage.status, 'PARTIAL');
  const cqReport = res.agentReports?.find((r) => r.agentId === 'code-quality');
  assert.equal(cqReport?.status, 'budget_skipped');

  // Verify src/file1.ts appears ONLY ONCE in skippedFiles for code-quality (not duplicated)
  const file1Skips = res.skippedFiles.filter((s) => s.filename === 'src/file1.ts');
  assert.equal(file1Skips.length, 1);

  assert.ok((res.budget?.maxConcurrentModelCallsObserved ?? 0) >= 1);
  assert.ok((res.budget?.maxConcurrentModelCallsObserved ?? 99) <= 2);
  assert.equal(res.budget?.maxConcurrentModelCallsLimit, 2);

  const checkOut = buildCheckOutput(res, {
    headSha: 'sha-midrun-skip',
    model: 'test-model',
    durationMs: 900,
  });
  assert.ok(checkOut.summary.includes(`max concurrent=${res.budget?.maxConcurrentModelCallsObserved}/2`));

  const logBlock = formatReviewLogBlock(res, {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pullNumber: 303,
    headSha: 'sha-midrun-skip',
    deliveryId: 'd-telemetry',
    durationMs: 900,
  });
  assert.ok(logBlock.includes(`maxConcurrentCalls=${res.budget?.maxConcurrentModelCallsObserved}/2`));
});

test('Phase 3 regression: Extended shared cooldown blocks a second worker across multiple extensions and preserves abort safety', async () => {
  let fakeNow = 0;
  let extendOnce = true;
  const limiter = createGlobalModelLimiter(1, {
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      fakeNow += ms;
      // Extend cooldown right as the waiting worker finishes its first cooldown sleep!
      if (extendOnce) {
        extendOnce = false;
        limiter.notifyRateLimit(1500, 'worker-1-re429');
      }
    },
  });

  // Hold the single slot briefly while Worker 2 queues behind it, then trigger cooldown 1000ms
  let releaseWorker1!: () => void;
  const worker1Entered = new Promise<void>((r) => {
    releaseWorker1 = r;
  });
  const holder = limiter.runWithLimit(async () => {
    await worker1Entered;
    limiter.notifyRateLimit(1000, 'worker-1');
  });

  let worker2EnteredAt = -1;
  const worker2 = limiter.runWithLimit(async () => {
    worker2EnteredAt = fakeNow;
    return 'ok';
  });

  releaseWorker1();
  await holder;
  const result = await worker2;

  assert.equal(result, 'ok');
  // First cooldown was 1000ms, extended mid-wait by another 1500ms -> worker 2 must not enter before t=2500ms!
  assert.ok(worker2EnteredAt >= 2500);
  assert.equal(limiter.getActiveCount(), 0);

  // Abort during cooldown immediately rejects without leaking permits
  limiter.notifyRateLimit(5000, 'abort-test');
  const ac = new AbortController();
  const waitPromise = limiter.runWithLimit(async () => 'should-not-run', ac.signal);
  ac.abort();
  await assert.rejects(waitPromise, (err: unknown) => err instanceof Error && err.name === 'AbortError');
  assert.equal(limiter.getActiveCount(), 0);
});

test('Phase 3 regression: Cooldown waiting neither consumes HTTP requestTimeoutMs nor bills tokens on pre-dispatch abort', async () => {
  const realLimiter = createGlobalModelLimiter(1);
  realLimiter.notifyRateLimit(120); // 120ms real cooldown > 70ms HTTP requestTimeoutMs

  const agent = getSpecialistAgents(['security'])[0];
  const tracker = new ReviewBudgetTracker({
    tokenCap: 10000,
    pricing: { inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 },
  });

  let httpCalls = 0;
  const outcome = await executeBatchWithRetry({
    batch: {
      files: [
        {
          filename: 'src/ok.ts',
          status: 'modified',
          tier: 1,
          annotatedPatch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
          addedLines: new Set([2]),
          truncated: false,
        },
      ],
      estimatedPromptChars: 120,
    },
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config({
      requestTimeoutMs: 70,
      reviewDeadlineMs: 5000,
    }),
    limiter: realLimiter,
    budgetTracker: tracker,
    deadlineAt: Date.now() + 5000,
    maxAttempts: 2,
    nowFn: () => Date.now(),
    sleepFn: async (ms) => new Promise((r) => setTimeout(r, ms)),
    randomFn: () => 0,
    client: {
      async createChatCompletion(_params, options) {
        httpCalls++;
        await new Promise((r) => setTimeout(r, 35)); // < 70ms HTTP timeout even though total (120 + 35) > 70ms!
        assert.equal(options.signal?.aborted, false);
        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          content: '{"findings":[]}',
        };
      },
    },
  });

  assert.equal(httpCalls, 1);
  assert.equal(outcome.ok, true);
  assert.equal(tracker.getSummary().totalTokens, 120);
  assert.equal(tracker.getCommittedInFlightTokens(), 0);

  // Aborting while waiting in cooldown must NOT invoke HTTP or charge any tokens
  realLimiter.notifyRateLimit(500);
  const tracker2 = new ReviewBudgetTracker({
    tokenCap: 10000,
    pricing: { inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 },
  });
  const ac = new AbortController();
  let blockedHttpCalls = 0;
  setTimeout(() => ac.abort(), 30);

  const abortedOutcome = await executeBatchWithRetry({
    batch: {
      files: [
        {
          filename: 'src/aborted.ts',
          status: 'modified',
          tier: 1,
          annotatedPatch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
          addedLines: new Set([2]),
          truncated: false,
        },
      ],
      estimatedPromptChars: 120,
    },
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config({ requestTimeoutMs: 1000, reviewDeadlineMs: 5000 }),
    limiter: realLimiter,
    budgetTracker: tracker2,
    deadlineAt: Date.now() + 5000,
    maxAttempts: 2,
    nowFn: () => Date.now(),
    sleepFn: async (ms) => new Promise((r) => setTimeout(r, ms)),
    randomFn: () => 0,
    signal: ac.signal,
    client: {
      async createChatCompletion() {
        blockedHttpCalls++;
        return { finishReason: 'stop', content: '{"findings":[]}' };
      },
    },
  });

  assert.equal(blockedHttpCalls, 0);
  assert.equal(abortedOutcome.ok, false);
  if (!abortedOutcome.ok) assert.equal(abortedOutcome.kind, 'aborted');
  assert.equal(tracker2.getSummary().totalTokens, 0);
  assert.equal(tracker2.getCommittedInFlightTokens(), 0);
});

test('Phase 3 regression: Concurrent workers cannot collectively exceed global token or cost caps', async () => {
  // 1. Token cap: only 1 of 2 simultaneous workers fits inside 2500 tokens even when both launch on tick 0
  let tokenDispatched = 0;
  const tokenRes = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 304,
      title: 'Concurrent token cap',
      files: [
        {
          filename: 'src/concurrent.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
        },
      ],
    },
    {
      headSha: 'sha-concurrent-token-cap',
      config: makePhase3Config({
        agentIds: ['security', 'logic-bug'],
        maxReviewTokenBudget: 2500,
        maxConcurrentModelCalls: 2,
      }),
      client: {
        async createChatCompletion() {
          tokenDispatched++;
          await new Promise((r) => setTimeout(r, 25));
          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 700, completion_tokens: 500, total_tokens: 1200 },
            content: '{"findings":[]}',
          };
        },
      },
    }
  );

  assert.equal(tokenRes.status, 'success');
  if (tokenRes.status !== 'success') return;
  assert.ok(tokenDispatched >= 1);
  assert.ok((tokenRes.budget?.tokensConsumed ?? Infinity) <= 2500);

  // 2. Cost cap: tight USD cap blocks concurrent oversubscription via ReviewBudgetTracker commitments
  const costTracker = new ReviewBudgetTracker({
    tokenCap: 100000,
    costCapUsd: 0.001, // $0.001 max
    pricing: { inputPer1MTokens: 0.5, outputPer1MTokens: 1.0 },
  });
  // First worker commits 700 prompt ($0.00035) + 500 comp ($0.00050) = $0.00085 -> allowed!
  const c1 = costTracker.tryReserveCall('security', 700, 500);
  // Second concurrent worker needs $0.00085 -> 0.00085 + 0.00085 = $0.00170 > $0.001 -> must be blocked!
  const c2 = costTracker.tryReserveCall('logic-bug', 700, 500);
  assert.ok(c1 !== null);
  assert.equal(c2, null);
  costTracker.settleCommitment(c1!, 700, 100); // settles at $0.00045
  // After settlement ($0.00045 spent, $0.00055 remaining), a smaller call ($0.00045) now fits cleanly
  const c3 = costTracker.tryReserveCall('logic-bug', 700, 100);
  assert.ok(c3 !== null);
  costTracker.settleCommitment(c3!, 700, 100);
  assert.ok(costTracker.getSummary().estimatedCostUsd <= 0.001);
});

test('Phase 3 regression: Releasing unused reservation never creates artificial headroom or exposes another pending reservation', () => {
  // Total = 6000; reserves: security=2000, logic-bug=2000, code-quality=1500 -> initial headroom = 500
  const tracker = new ReviewBudgetTracker({
    tokenCap: 6000,
    pricing: { inputPer1MTokens: 0.15, outputPer1MTokens: 0.6 },
    reservedByAgent: new Map<AgentId, number>([
      ['security', 2000],
      ['logic-bug', 2000],
      ['code-quality', 1500],
    ]),
  });

  // Security commits 1500 from reserve, but settles at 3000 (overshooting reserve + exhausting 500 headroom + 500 extra)
  const secId = tracker.tryReserveCall('security', 700, 800);
  assert.ok(secId !== null);
  tracker.settleCommitment(secId!, 1000, 2000);
  tracker.releaseUnusedReserve('security');

  // Logic-bug commits and uses only 1000 of its 2000 reserve, then releases remaining 1000
  const logicId = tracker.tryReserveCall('logic-bug', 600, 400);
  assert.ok(logicId !== null);
  tracker.settleCommitment(logicId!, 600, 400);
  const freed = tracker.releaseUnusedReserve('logic-bug');
  assert.equal(freed, 1000);

  // Total used = 4000, global remaining = 2000, code-quality reserve = 1500 -> exact true headroom = 500 (NOT 1000!)
  assert.equal(tracker.getAgentRemainingReserve('code-quality'), 1500);
  assert.equal(tracker.getRemainingHeadroom(), 500);

  // An extra non-code-quality call requesting 800 (> 500 headroom) must be rejected so code-quality's 1500 stays safe
  assert.equal(tracker.tryReserveCall('performance', 600, 200), null);
  // Meanwhile code-quality's full 1500 reservation is still guaranteed!
  const cqId = tracker.tryReserveCall('code-quality', 900, 600);
  assert.ok(cqId !== null);
  tracker.settleCommitment(cqId!, 900, 600);
  assert.equal(tracker.getSummary().totalTokens, 5500);
});

test('Phase 3 regression: Worst-case output token and cost commitments prevent concurrent oversubscription while keeping concurrency 2', async () => {
  const twoAgentFile: ReviewFile[] = [
    {
      filename: 'src/concurrent-max.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
    },
  ];
  const basePr = {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pull_number: 305,
    title: 'Concurrent max output regression',
    files: twoAgentFile,
  };

  // Helper that synchronizes both workers so they genuinely execute concurrently in-flight
  const runConcurrentMaxCase = async (overrides: Partial<ReviewAgentConfig>) => {
    let inFlight = 0;
    let peak = 0;
    let bothArrived!: () => void;
    const waitBoth = new Promise<void>((resolve) => {
      bothArrived = resolve;
    });
    const observedMaxCompletionTokens: number[] = [];

    const res = await runPullRequestReview(basePr, {
      headSha: 'sha-concurrent-max',
      config: makePhase3Config({
        agentIds: ['security', 'logic-bug'],
        maxConcurrentModelCalls: 2,
        maxModelOutputTokens: 4096,
        ...overrides,
      }),
      client: {
        async createChatCompletion(params) {
          inFlight++;
          if (inFlight > peak) peak = inFlight;
          if (inFlight >= 2) {
            bothArrived();
          } else {
            await Promise.race([waitBoth, new Promise((r) => setTimeout(r, 150))]);
          }
          try {
            const permittedMax = params.max_completion_tokens;
            observedMaxCompletionTokens.push(permittedMax);
            const promptTokens = Math.ceil(
              (params.messages[0].content.length + params.messages[1].content.length) / 4
            );
            return {
              finishReason: 'stop',
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: permittedMax,
                total_tokens: promptTokens + permittedMax,
              },
              content: '{"findings":[]}',
            };
          } finally {
            inFlight--;
          }
        },
      },
    });

    return { res, peak, observedMaxCompletionTokens };
  };

  // 1. Generous budget (10,000 tokens) keeps concurrency=2 at full 4,096 completion tokens each
  const generous = await runConcurrentMaxCase({
    maxReviewTokenBudget: 10000,
    maxReviewCostUsd: 0.05,
  });
  assert.equal(generous.res.status, 'success');
  if (generous.res.status !== 'success') return;
  assert.equal(generous.peak, 2);
  assert.equal(generous.res.budget?.maxConcurrentModelCallsObserved, 2);
  assert.deepEqual(generous.observedMaxCompletionTokens, [4096, 4096]);
  assert.ok((generous.res.budget?.tokensConsumed ?? Infinity) <= 10000);

  // 2. Tight token budget (8,000 tokens < 2*(prompt+4096)) preserves concurrency=2 without ever exceeding 8,000
  const tightTokens = await runConcurrentMaxCase({
    maxReviewTokenBudget: 8000,
    maxReviewCostUsd: 0.05,
  });
  assert.equal(tightTokens.res.status, 'success');
  if (tightTokens.res.status !== 'success') return;
  assert.equal(tightTokens.peak, 2);
  assert.equal(tightTokens.res.budget?.maxConcurrentModelCallsObserved, 2);
  assert.equal(tightTokens.res.coverage.status, 'FULL');
  assert.ok((tightTokens.res.budget?.tokensConsumed ?? Infinity) <= 8000);

  // 3. Tight cost budget ($0.005 with $1.00/1M output cost -> 2*4096 output alone would cost $0.008192 > $0.005)
  const tightCost = await runConcurrentMaxCase({
    maxReviewTokenBudget: 100000,
    maxReviewCostUsd: 0.005,
    modelInputCostPer1MTokens: 0.15,
    modelOutputCostPer1MTokens: 1.0,
  });
  assert.equal(tightCost.res.status, 'success');
  if (tightCost.res.status !== 'success') return;
  assert.equal(tightCost.peak, 2);
  assert.equal(tightCost.res.budget?.maxConcurrentModelCallsObserved, 2);
  assert.equal(tightCost.res.coverage.status, 'FULL');
  assert.ok((tightCost.res.budget?.estimatedCostUsd ?? Infinity) <= 0.005);
});

test('Phase 3 regression: Pre-dispatch abort, in-flight cancellation, 429 error, and 503 failure all release commitments cleanly', async () => {
  const agent = getSpecialistAgents(['security'])[0];
  const singleBatch = {
    files: [
      {
        filename: 'src/release.ts',
        status: 'modified' as const,
        tier: 1 as const,
        annotatedPatch: '@@ -1 +1,2 @@\n const a = 1;\n+const b = 2;',
        addedLines: new Set([2]),
        truncated: false,
      },
    ],
    estimatedPromptChars: 120,
  };
  const pricing = { inputPer1MTokens: 0.15, outputPer1MTokens: 1.0 };

  const makeTracker = () =>
    new ReviewBudgetTracker({
      tokenCap: 10000,
      costCapUsd: 0.02,
      pricing,
      reservedByAgent: new Map<AgentId, number>([['security', 2000]]),
    });

  // 1. Pre-dispatch cancellation while waiting in cooldown
  const cooldownLimiter = createGlobalModelLimiter(1);
  cooldownLimiter.notifyRateLimit(400);
  const tPreAbort = makeTracker();
  const acPre = new AbortController();
  setTimeout(() => acPre.abort(), 20);
  const preAbortOut = await executeBatchWithRetry({
    batch: singleBatch,
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config({ requestTimeoutMs: 1000, reviewDeadlineMs: 5000 }),
    limiter: cooldownLimiter,
    budgetTracker: tPreAbort,
    deadlineAt: Date.now() + 5000,
    maxAttempts: 1,
    nowFn: () => Date.now(),
    sleepFn: async (ms) => new Promise((r) => setTimeout(r, ms)),
    randomFn: () => 0,
    signal: acPre.signal,
    client: {
      async createChatCompletion() {
        throw new Error('Should not dispatch on pre-dispatch abort');
      },
    },
  });
  assert.equal(preAbortOut.ok, false);
  if (!preAbortOut.ok) assert.equal(preAbortOut.kind, 'aborted');
  assert.equal(tPreAbort.getCommittedInFlightTokens(), 0);
  assert.equal(tPreAbort.getCommittedInFlightCostUsd(), 0);
  assert.equal(tPreAbort.getSummary().totalTokens, 0);
  assert.equal(tPreAbort.getAgentRemainingReserve('security'), 2000);

  // 2. In-flight cancellation after worst-case commitment and HTTP dispatch
  const tMidAbort = makeTracker();
  const acMid = new AbortController();
  let observedMidInFlightTokens = 0;
  let observedMidInFlightCost = 0;
  const midAbortOut = await executeBatchWithRetry({
    batch: singleBatch,
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config({ requestTimeoutMs: 5000, reviewDeadlineMs: 10000 }),
    budgetTracker: tMidAbort,
    deadlineAt: Date.now() + 10000,
    maxAttempts: 1,
    nowFn: () => Date.now(),
    sleepFn: async () => {},
    randomFn: () => 0,
    signal: acMid.signal,
    client: {
      async createChatCompletion(_params, options) {
        observedMidInFlightTokens = tMidAbort.getCommittedInFlightTokens();
        observedMidInFlightCost = tMidAbort.getCommittedInFlightCostUsd();
        acMid.abort();
        const err = new Error('aborted');
        err.name = options.signal?.aborted ? 'AbortError' : 'Error';
        throw err;
      },
    },
  });
  assert.ok(observedMidInFlightTokens > 4096);
  assert.ok(observedMidInFlightCost > 0.004);
  assert.equal(midAbortOut.ok, false);
  if (!midAbortOut.ok) assert.equal(midAbortOut.kind, 'aborted');
  assert.equal(tMidAbort.getCommittedInFlightTokens(), 0);
  assert.equal(tMidAbort.getCommittedInFlightCostUsd(), 0);
  assert.equal(tMidAbort.getSummary().totalTokens, 0);
  assert.equal(tMidAbort.getAgentRemainingReserve('security'), 2000);

  // 3. Failed 429 request cancels worst-case token & cost commitments and charges nothing
  const t429 = makeTracker();
  const out429 = await executeBatchWithRetry({
    batch: singleBatch,
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config(),
    budgetTracker: t429,
    deadlineAt: Date.now() + 10000,
    maxAttempts: 1,
    nowFn: () => Date.now(),
    sleepFn: async () => {},
    randomFn: () => 0,
    client: {
      async createChatCompletion() {
        assert.ok(t429.getCommittedInFlightTokens() > 4096);
        assert.ok(t429.getCommittedInFlightCostUsd() > 0.004);
        throw new RateLimitError(429, { error: { message: 'rate limit' } }, 'rate limit', new Headers());
      },
    },
  });
  assert.equal(out429.ok, false);
  assert.equal(t429.getCommittedInFlightTokens(), 0);
  assert.equal(t429.getCommittedInFlightCostUsd(), 0);
  assert.equal(t429.getSummary().totalTokens, 0);
  assert.equal(t429.getAgentRemainingReserve('security'), 2000);

  // 4. Failed 503 request after dispatch settles only input prompt cost & releases output commitment
  const t503 = makeTracker();
  const out503 = await executeBatchWithRetry({
    batch: singleBatch,
    systemPrompt: agent.systemPrompt,
    agentId: 'security',
    promptVersion: agent.promptVersion,
    config: makePhase3Config(),
    budgetTracker: t503,
    deadlineAt: Date.now() + 10000,
    maxAttempts: 1,
    nowFn: () => Date.now(),
    sleepFn: async () => {},
    randomFn: () => 0,
    client: {
      async createChatCompletion() {
        assert.ok(t503.getCommittedInFlightTokens() > 4096);
        throw new InternalServerError(503, {}, 'unavailable', new Headers());
      },
    },
  });
  assert.equal(out503.ok, false);
  assert.equal(t503.getCommittedInFlightTokens(), 0);
  assert.equal(t503.getCommittedInFlightCostUsd(), 0);
  assert.equal(t503.getSummary().completionTokens, 0);
  assert.ok(t503.getSummary().promptTokens > 0);
  assert.ok(t503.getSummary().estimatedCostUsd < 0.001);
  assert.ok(t503.getAgentRemainingReserve('security') > 1000);
});

test('Phase 3 regression: Rate-limit reset header selection prefers retry-after/token reset and ignores oversized or invalid headers', async () => {
  // Multiple headers: retry-after / token-reset take precedence over request-reset
  assert.equal(
    parseRateLimitResetMs({
      'retry-after': '2',
      'x-ratelimit-reset-tokens': '8s',
      'x-ratelimit-reset-requests': '10m',
    }),
    8000
  );
  assert.equal(
    parseRateLimitResetMs({
      'retry-after': '12',
      'x-ratelimit-reset-tokens': '4s',
      'x-ratelimit-reset-requests': '45s',
    }),
    12000
  );

  // Oversized request-reset without primary headers is ignored; invalid headers ignored; extreme primary values clamped to 120s
  assert.equal(parseRateLimitResetMs({ 'x-ratelimit-reset-requests': '10m' }), undefined);
  assert.equal(
    parseRateLimitResetMs({
      'retry-after': 'not-a-number',
      'x-ratelimit-reset-tokens': '-3s',
      'x-ratelimit-reset-requests': 'invalid',
    }),
    undefined
  );
  assert.equal(
    parseRateLimitResetMs({
      'retry-after': 'invalid',
      'x-ratelimit-reset-tokens': '4s',
    }),
    4000
  );
  assert.equal(parseRateLimitResetMs({ 'x-ratelimit-reset-tokens': '10m' }), 120000);

  // Live batch retry with accessibility: 12h request-reset must NOT trigger false 10s deadline abort
  const a11yAgent = getSpecialistAgents(['accessibility'])[0];
  let fakeNow = 1000;
  const slept: number[] = [];
  const limiter = createGlobalModelLimiter(2, {
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      slept.push(ms);
      fakeNow += ms;
    },
  });
  let attempts = 0;

  const outcome = await executeBatchWithRetry({
    batch: {
      files: [
        {
          filename: 'src/ui/Modal.tsx',
          status: 'added',
          tier: 1,
          annotatedPatch: '@@ -0,0 +1 @@\n+<div onClick={onSave}>Save</div>',
          addedLines: new Set([1]),
          truncated: false,
        },
      ],
      estimatedPromptChars: 100,
    },
    systemPrompt: a11yAgent.systemPrompt,
    agentId: 'accessibility',
    promptVersion: a11yAgent.promptVersion,
    config: makePhase3Config({
      reviewDeadlineMs: 10000,
      nowFn: () => fakeNow,
      sleepFn: async (ms) => {
        slept.push(ms);
        fakeNow += ms;
      },
      randomFn: () => 0,
    }),
    limiter,
    deadlineAt: fakeNow + 10000,
    maxAttempts: 2,
    nowFn: () => fakeNow,
    sleepFn: async (ms) => {
      slept.push(ms);
      fakeNow += ms;
    },
    randomFn: () => 0,
    client: {
      async createChatCompletion() {
        attempts++;
        if (attempts === 1) {
          throw new RateLimitError(
            429,
            { error: { message: 'rate limit' } },
            'rate limit',
            new Headers({
              'retry-after': '2',
              'x-ratelimit-reset-tokens': '4s',
              'x-ratelimit-reset-requests': '12h',
            })
          );
        }
        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
          content: '{"findings":[]}',
        };
      },
    },
  });

  assert.equal(attempts, 2);
  assert.equal(outcome.ok, true);
  assert.deepEqual(slept, [4000]);
});

test('Phase 3 regression: Retry delay exceeding remaining review deadline aborts before scheduling and does not notify shared limiter', async () => {
  const a11yAgent = getSpecialistAgents(['accessibility'])[0];
  const sampleBatch = {
    files: [
      {
        filename: 'src/ui/Banner.html',
        status: 'modified' as const,
        tier: 1 as const,
        annotatedPatch: '@@ -1 +1 @@\n+<img src="/a.png">',
        addedLines: new Set([1]),
        truncated: false,
      },
    ],
    estimatedPromptChars: 80,
  };

  // Case 1: Retry delay (15s) exceeds remaining deadline (10s) -> fails cleanly WITHOUT notifying limiter or sleeping
  let fakeNow1 = 5000;
  const slept1: number[] = [];
  const logs1: string[] = [];
  const limiter1 = createGlobalModelLimiter(2, {
    nowFn: () => fakeNow1,
    sleepFn: async (ms) => {
      slept1.push(ms);
      fakeNow1 += ms;
    },
    logger: { log: (m) => logs1.push(m) },
  });

  const failedOutcome = await executeBatchWithRetry({
    batch: sampleBatch,
    systemPrompt: a11yAgent.systemPrompt,
    agentId: 'accessibility',
    promptVersion: a11yAgent.promptVersion,
    config: makePhase3Config({
      reviewDeadlineMs: 10000,
      nowFn: () => fakeNow1,
      sleepFn: async (ms) => {
        slept1.push(ms);
        fakeNow1 += ms;
      },
      randomFn: () => 0,
      logger: { log: (m) => logs1.push(m) },
    }),
    limiter: limiter1,
    deadlineAt: fakeNow1 + 10000,
    maxAttempts: 3,
    nowFn: () => fakeNow1,
    sleepFn: async (ms) => {
      slept1.push(ms);
      fakeNow1 += ms;
    },
    randomFn: () => 0,
    client: {
      async createChatCompletion() {
        throw new RateLimitError(
          429,
          { error: { message: 'rate limit' } },
          'rate limit',
          new Headers({ 'x-ratelimit-reset-tokens': '15s' })
        );
      },
    },
  });

  assert.equal(failedOutcome.ok, false);
  if (!failedOutcome.ok) {
    assert.equal(failedOutcome.errorCode, 'RATE_LIMITED');
    assert.ok(failedOutcome.safeMessage.includes('Review deadline exceeded before retry.'));
  }
  assert.equal(limiter1.getCooldownRemainingMs(), 0);
  assert.equal(slept1.length, 0);
  assert.equal(logs1.some((l) => l.includes('ModelLimiter cooldown activated')), false);
  assert.equal(logs1.some((l) => l.includes('Groq retry scheduled')), false);

  // Case 2: Retry delay (3s) fits inside remaining deadline (10s) -> DOES notify limiter before sleeping & succeeds
  let fakeNow2 = 5000;
  let observedCooldownDuringSleep = 0;
  let attempts2 = 0;
  const limiter2 = createGlobalModelLimiter(2, {
    nowFn: () => fakeNow2,
    sleepFn: async (ms) => {
      fakeNow2 += ms;
    },
  });

  const recoveredOutcome = await executeBatchWithRetry({
    batch: sampleBatch,
    systemPrompt: a11yAgent.systemPrompt,
    agentId: 'accessibility',
    promptVersion: a11yAgent.promptVersion,
    config: makePhase3Config({
      reviewDeadlineMs: 10000,
      nowFn: () => fakeNow2,
      sleepFn: async (ms) => {
        observedCooldownDuringSleep = limiter2.getCooldownRemainingMs();
        fakeNow2 += ms;
      },
      randomFn: () => 0,
    }),
    limiter: limiter2,
    deadlineAt: fakeNow2 + 10000,
    maxAttempts: 3,
    nowFn: () => fakeNow2,
    sleepFn: async (ms) => {
      observedCooldownDuringSleep = limiter2.getCooldownRemainingMs();
      fakeNow2 += ms;
    },
    randomFn: () => 0,
    client: {
      async createChatCompletion() {
        attempts2++;
        if (attempts2 === 1) {
          throw new RateLimitError(
            429,
            { error: { message: 'rate limit' } },
            'rate limit',
            new Headers({ 'x-ratelimit-reset-tokens': '3s' })
          );
        }
        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 120, completion_tokens: 15, total_tokens: 135 },
          content: '{"findings":[]}',
        };
      },
    },
  });

  assert.equal(attempts2, 2);
  assert.equal(recoveredOutcome.ok, true);
  assert.equal(observedCooldownDuringSleep, 3000);
});
