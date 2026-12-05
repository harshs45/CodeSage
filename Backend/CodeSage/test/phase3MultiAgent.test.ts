import test from 'node:test';
import assert from 'node:assert/strict';
import { InternalServerError } from 'groq-sdk';
import { buildCheckOutput } from '../src/checks/checkOutputBuilder';
import {
  EVALUATION_CORPUS_CASES,
  EVALUATION_CORPUS_VERSION,
} from '../src/eval/corpus';
import { runEvaluationCorpus } from '../src/eval/runner';
import { formatReviewLogBlock } from '../src/logging/reviewLogger';
import { getSpecialistAgents } from '../src/reviewer/agents';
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
  assert.equal(checkOut.conclusion, 'neutral');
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
