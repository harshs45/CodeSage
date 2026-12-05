import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {
  AuthenticationError,
  NotFoundError,
  RateLimitError,
  InternalServerError,
  APIConnectionTimeoutError,
} from 'groq-sdk';
import { runPullRequestReview, ReviewAgentConfig } from '../src/reviewer/reviewAgent';
import { classifyGitHubError } from '../src/github';
import { formatResultStateLine } from '../src/logging/reviewLogger';
import { ReviewInput } from '../src/types';
import { SAMPLE_PY_LOGIC_FILE, SAMPLE_TS_SECURITY_FILE } from './fixtures/sampleDiffs';

function baseConfig(overrides: Partial<ReviewAgentConfig> = {}): ReviewAgentConfig {
  return {
    model: 'test-model',
    useJsonMode: true,
    maxFilesPerReview: 30,
    maxCharsPerPatch: 12000,
    maxTotalCharsPerReview: 60000,
    maxModelOutputTokens: 4096,
    requestTimeoutMs: 5000,
    reviewDeadlineMs: 30000,
    sleepFn: async () => {},
    randomFn: () => 0,
    ...overrides,
  };
}

function sampleInput(): ReviewInput {
  return {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pull_number: 42,
    title: 'SECRET_TITLE_DO_NOT_SEND_TO_MODEL',
    headSha: 'headsha123',
    files: [SAMPLE_TS_SECURITY_FILE, SAMPLE_PY_LOGIC_FILE],
  };
}

test('runPullRequestReview separates anchored and unanchored findings, strips fences, and omits PR title from prompt', async () => {
  let capturedUserPrompt = '';
  let capturedSystemPrompt = '';

  const result = await runPullRequestReview(sampleInput(), {
    headSha: 'headsha123',
    config: baseConfig({ agentIds: ['security'] }),
    client: {
      async createChatCompletion(params) {
        capturedSystemPrompt = params.messages[0].content;
        capturedUserPrompt = params.messages[1].content;
        return {
          finishReason: 'stop',
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
          content: [
            '```json',
            JSON.stringify({
              findings: [
                {
                  severity: 'critical',
                  category: 'security',
                  filename: 'src/db/users.ts',
                  line: 11, // '+' added line
                  message: 'SQL injection via template string interpolation.',
                  suggestion: 'Use parameterized query placeholders.',
                  confidence: 'high',
                },
                {
                  severity: 'medium',
                  category: 'bug',
                  filename: 'src/db/users.ts',
                  line: 10, // context line (not '+' added) -> unanchored!
                  message: 'Missing input validation on email parameter.',
                  suggestion: 'Validate email format before querying.',
                  confidence: 'medium',
                },
                {
                  severity: 'low',
                  category: 'logic',
                  filename: 'src/calc.py',
                  line: null,
                  message: 'Division by zero is unhandled when b == 0.',
                  suggestion: 'Check `if b == 0:` before dividing.',
                  confidence: 'high',
                },
              ],
            }),
            '```',
          ].join('\n'),
        };
      },
    },
  });

  assert.ok(capturedSystemPrompt.includes('UNTRUSTED DATA'));
  assert.ok(!capturedUserPrompt.includes('SECRET_TITLE_DO_NOT_SEND_TO_MODEL'));
  assert.ok(capturedUserPrompt.includes('L11 +   const sql ='));

  assert.equal(result.status, 'success');
  if (result.status !== 'success') return;

  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].line, 11);
  assert.equal(result.unanchored.length, 2);
  assert.equal(result.coverage.status, 'FULL');
  assert.deepEqual(result.usage, { promptTokens: 100, completionTokens: 50, totalTokens: 150 });
  assert.equal(formatResultStateLine(result), 'REVIEW COMPLETE: 1 findings');
});

test('runPullRequestReview allows clean PR with zero findings and avoids API call when only excluded files exist', async () => {
  const cleanResult = await runPullRequestReview(sampleInput(), {
    headSha: 'headsha123',
    config: baseConfig(),
    client: {
      async createChatCompletion() {
        return {
          finishReason: 'stop',
          content: JSON.stringify({ findings: [] }),
        };
      },
    },
  });

  assert.equal(cleanResult.status, 'success');
  if (cleanResult.status === 'success') {
    assert.equal(cleanResult.findings.length, 0);
    assert.equal(formatResultStateLine(cleanResult), 'REVIEW COMPLETE: 0 findings');
  }

  let calledGroq = false;
  const onlyExcluded = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 2,
      title: 'Lockfile only',
      files: [
        { filename: 'package-lock.json', status: 'modified', additions: 10, deletions: 5, changes: 15, patch: '@@ -1 +1 @@\n-a\n+b' },
      ],
    },
    {
      headSha: 'sha-lock',
      config: baseConfig(),
      client: {
        async createChatCompletion() {
          calledGroq = true;
          throw new Error('Should not be called');
        },
      },
    }
  );
  assert.equal(calledGroq, false);
  assert.equal(onlyExcluded.status, 'success');
});

test('Failure modes: invalid key (401), bad model (404), 429 retry, 5xx retry, timeout, context-length reduction', async () => {
  // 1. 401 - no retry
  let authAttempts = 0;
  const authFail = await runPullRequestReview(sampleInput(), {
    headSha: 's',
    config: baseConfig({ agentIds: ['security'] }),
    client: {
      async createChatCompletion() {
        authAttempts++;
        throw new AuthenticationError(401, { error: { message: 'bad key' } }, 'bad key', new Headers());
      },
    },
  });
  assert.equal(authAttempts, 1);
  assert.equal(authFail.status, 'failed');
  if (authFail.status === 'failed') assert.equal(authFail.errorCode, 'UNAUTHORIZED');

  // 2. 404 - no retry
  let modelAttempts = 0;
  const modelFail = await runPullRequestReview(sampleInput(), {
    headSha: 's',
    config: baseConfig({ agentIds: ['security'] }),
    client: {
      async createChatCompletion() {
        modelAttempts++;
        throw new NotFoundError(404, { error: { message: 'model_not_found' } }, 'not found', new Headers());
      },
    },
  });
  assert.equal(modelAttempts, 1);
  assert.equal(modelFail.status, 'failed');
  if (modelFail.status === 'failed') assert.equal(modelFail.errorCode, 'MODEL_NOT_FOUND');

  // 3. 429 - bounded retry honoring Retry-After, then succeeds on attempt 2
  const sleptMs: number[] = [];
  let rateAttempts = 0;
  const rateRecover = await runPullRequestReview(sampleInput(), {
    headSha: 's',
    config: baseConfig({ agentIds: ['security'], sleepFn: async (ms) => { sleptMs.push(ms); } }),
    client: {
      async createChatCompletion() {
        rateAttempts++;
        if (rateAttempts === 1) {
          throw new RateLimitError(
            429,
            { error: { message: 'rate limit' } },
            'rate limit',
            new Headers({ 'retry-after': '2' })
          );
        }
        return { finishReason: 'stop', content: '{"findings":[]}' };
      },
    },
  });
  assert.equal(rateAttempts, 2);
  assert.equal(sleptMs[0], 2000);
  assert.equal(rateRecover.status, 'success');

  // 4. 5xx - bounded max 3 retries then fails
  let serverAttempts = 0;
  const serverFail = await runPullRequestReview(sampleInput(), {
    headSha: 's',
    config: baseConfig({ agentIds: ['security'] }),
    client: {
      async createChatCompletion() {
        serverAttempts++;
        throw new InternalServerError(503, {}, 'unavailable', new Headers());
      },
    },
  });
  assert.equal(serverAttempts, 3);
  assert.equal(serverFail.status, 'failed');
  if (serverFail.status === 'failed') assert.equal(serverFail.errorCode, 'PROVIDER_ERROR');

  // 5. Timeout - no blind retry
  let timeoutAttempts = 0;
  const timeoutFail = await runPullRequestReview(sampleInput(), {
    headSha: 's',
    config: baseConfig({ agentIds: ['security'] }),
    client: {
      async createChatCompletion() {
        timeoutAttempts++;
        throw new APIConnectionTimeoutError({ message: 'timed out' });
      },
    },
  });
  assert.equal(timeoutAttempts, 1);
  assert.equal(timeoutFail.status, 'failed');
  if (timeoutFail.status === 'failed') assert.equal(timeoutFail.errorCode, 'TIMEOUT');

  // 6. Context length / 413 - splits batch dynamically instead of silently dropping files
  let ctxAttempts = 0;
  const largeFiles: ReviewInput = {
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    pull_number: 99,
    title: 'Large',
    files: Array.from({ length: 10 }, (_, idx) => ({
      filename: `src/file${idx}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@ -1 +1,2 @@\n const a = 1;\n+${'x'.repeat(1000)}`,
    })),
  };
  const ctxRecover = await runPullRequestReview(largeFiles, {
    headSha: 's',
    config: baseConfig({
      agentIds: ['security'],
      maxTotalCharsPerReview: 12000,
      maxUserPromptCharsPerRequest: 10000,
      maxFilesPerRequest: 6,
    }),
    client: {
      async createChatCompletion(params) {
        ctxAttempts++;
        if (ctxAttempts === 1) {
          const err = Object.assign(new Error('Request Entity Too Large'), { status: 413 });
          throw err;
        }
        assert.ok(params.messages[1].content.length < 10000);
        return { finishReason: 'stop', content: '{"findings":[]}' };
      },
    },
  });
  assert.equal(ctxAttempts, 4);
  assert.equal(ctxRecover.status, 'success');
  if (ctxRecover.status === 'success') {
    assert.equal(ctxRecover.coverage.status, 'FULL');
    assert.equal(ctxRecover.coverage.filesReviewed, 10);
  }
});

test('Failure modes: truncated output, malformed JSON, schema errors, unknown filename, invalid line all fail cleanly', async () => {
  const failureCases: Array<{
    name: string;
    finishReason: string;
    content: string;
    expectedCode: string;
  }> = [
    {
      name: 'truncated finish_reason length',
      finishReason: 'length',
      content: '{"findings":[{"severity":"high"',
      expectedCode: 'RESPONSE_TRUNCATED',
    },
    {
      name: 'malformed JSON',
      finishReason: 'stop',
      content: '{ not valid json',
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'schema-invalid extra root key',
      finishReason: 'stop',
      content: JSON.stringify({ findings: [], extra: true }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'invalid severity',
      finishReason: 'stop',
      content: JSON.stringify({
        findings: [
          {
            severity: 'blocker',
            category: 'bug',
            filename: 'src/calc.py',
            line: 1,
            message: 'msg',
            suggestion: 'fix',
            confidence: 'high',
          },
        ],
      }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'invalid category',
      finishReason: 'stop',
      content: JSON.stringify({
        findings: [
          {
            severity: 'high',
            category: 'style',
            filename: 'src/calc.py',
            line: 1,
            message: 'msg',
            suggestion: 'fix',
            confidence: 'high',
          },
        ],
      }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'invalid confidence',
      finishReason: 'stop',
      content: JSON.stringify({
        findings: [
          {
            severity: 'high',
            category: 'bug',
            filename: 'src/calc.py',
            line: 1,
            message: 'msg',
            suggestion: 'fix',
            confidence: 'certain',
          },
        ],
      }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'filename not in request',
      finishReason: 'stop',
      content: JSON.stringify({
        findings: [
          {
            severity: 'high',
            category: 'bug',
            filename: 'src/nonexistent.ts',
            line: 1,
            message: 'msg',
            suggestion: 'fix',
            confidence: 'high',
          },
        ],
      }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
    {
      name: 'invalid negative line number',
      finishReason: 'stop',
      content: JSON.stringify({
        findings: [
          {
            severity: 'high',
            category: 'bug',
            filename: 'src/calc.py',
            line: -3,
            message: 'msg',
            suggestion: 'fix',
            confidence: 'high',
          },
        ],
      }),
      expectedCode: 'INVALID_MODEL_OUTPUT',
    },
  ];

  for (const tc of failureCases) {
    const res = await runPullRequestReview(sampleInput(), {
      headSha: 'sha',
      config: baseConfig(),
      client: {
        async createChatCompletion() {
          return { finishReason: tc.finishReason, content: tc.content };
        },
      },
    });
    assert.equal(res.status, 'failed', `Expected failure for case: ${tc.name}`);
    if (res.status === 'failed') {
      assert.equal(res.errorCode, tc.expectedCode, `Unexpected code for case: ${tc.name}`);
      assert.ok(formatResultStateLine(res).startsWith('REVIEW FAILED:'));
    }
  }
});

test('classifyGitHubError maps 401, 403, 404, 429, and 5xx distinctly', () => {
  assert.equal(classifyGitHubError({ status: 401, message: 'Bad credentials' }).errorCode, 'GITHUB_UNAUTHORIZED');
  assert.equal(
    classifyGitHubError({
      status: 403,
      message: 'API rate limit exceeded',
      response: { headers: { 'x-ratelimit-remaining': '0' } },
    }).errorCode,
    'GITHUB_RATE_LIMIT'
  );
  assert.equal(classifyGitHubError({ status: 403, message: 'Resource not accessible' }).errorCode, 'GITHUB_FORBIDDEN');
  assert.equal(classifyGitHubError({ status: 404, message: 'Not Found' }).errorCode, 'GITHUB_NOT_FOUND');
  assert.equal(classifyGitHubError({ status: 429, message: 'Too many requests' }).errorCode, 'GITHUB_RATE_LIMIT');
  assert.equal(classifyGitHubError({ status: 502, message: 'Bad Gateway' }).errorCode, 'GITHUB_API_ERROR');
});

test('dist/server.js refuses to start when required Phase 1 env vars are missing', async () => {
  const serverEntry = path.resolve(process.cwd(), 'dist', 'server.js');
  const exitResult = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [serverEntry],
      {
        cwd: os.tmpdir(),
        env: {
          PATH: process.env.PATH ?? '',
          PORT: '0',
        },
        timeout: 5000,
      },
      (err, _stdout, stderr) => {
        const code = err && typeof (err as { code?: unknown }).code === 'number'
          ? (err as { code: number }).code
          : err
            ? 1
            : 0;
        resolve({ code, stderr });
      }
    );
  });

  assert.notEqual(exitResult.code, 0);
  assert.ok(exitResult.stderr.includes('Missing required environment variables'));
});

test('validateModelResponse strips reasoning <think> blocks and single-line fences', async () => {
  const res = await runPullRequestReview(sampleInput(), {
    headSha: 'sha-think',
    config: baseConfig({ useJsonMode: false }),
    client: {
      async createChatCompletion() {
        return {
          finishReason: 'stop',
          content: '<think>\nanalyzing diff...\n</think>\n```json {"findings": []} ```',
        };
      },
    },
  });
  assert.equal(res.status, 'success');
});

test('dist/server.js starts cleanly with valid test env, serves /health, and rejects unsigned webhooks with 401', async () => {
  const serverEntry = path.resolve(process.cwd(), 'dist', 'server.js');
  const testPort = 45991;
  const child = spawn(process.execPath, [serverEntry], {
    cwd: os.tmpdir(),
    env: {
      PATH: process.env.PATH ?? '',
      PORT: String(testPort),
      GITHUB_WEBHOOK_SECRET: 'local-e2e-test-secret',
      GITHUB_APP_ID: '4737427',
      GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nTEST\\n-----END RSA PRIVATE KEY-----',
      GROQ_API_KEY: 'gsk_local_e2e_test_only',
      GROQ_MODEL: 'test-model',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  try {
    // Wait until server prints listening line
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error(`Server start timeout. stderr=${stderr}`)), 5000);
      const check = () => {
        if (stdout.includes(`Server listening on port ${testPort}`)) {
          clearTimeout(deadline);
          resolve();
        }
      };
      child.stdout.on('data', check);
      child.on('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`Server exited prematurely (${code}). stderr=${stderr}`));
      });
    });

    const healthRes = await fetch(`http://127.0.0.1:${testPort}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok' });

    const webhookRes = await fetch(`http://127.0.0.1:${testPort}/webhook/github`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'opened' }),
    });
    assert.equal(webhookRes.status, 401);
  } finally {
    child.kill();
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(() => resolve(), 1000);
    });
  }
});

test('Multi-batch review covers 23 files, deduplicates findings across chunks, and aggregates usage', async () => {
  const bigPatchLines = Array.from({ length: 40 }, (_, i) => `+const bigLine${i} = "${'k'.repeat(180)}";`);
  const files: ReviewInput['files'] = [
    {
      filename: 'src/00_large.ts',
      status: 'modified',
      additions: 40,
      deletions: 0,
      changes: 40,
      patch: ['@@ -0,0 +1,40 @@', ...bigPatchLines].join('\n'),
    },
    ...Array.from({ length: 22 }, (_, idx) => ({
      filename: `src/mod${String(idx + 1).padStart(2, '0')}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: `@@ -1 +1,2 @@\n const base = 1;\n+const v${idx} = "${'m'.repeat(700)}";`,
    })),
  ];

  const promptLengths: number[] = [];
  let callIndex = 0;

  const res = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 101,
      title: '23 files PR',
      files,
    },
    {
      headSha: 'sha-23-files',
      config: baseConfig({
        agentIds: ['security'],
        maxUserPromptCharsPerRequest: 5500,
        maxFilesPerRequest: 6,
        maxRequestsPerReview: 12,
      }),
      client: {
        async createChatCompletion(params) {
          callIndex++;
          const userPrompt = params.messages[1].content;
          promptLengths.push(userPrompt.length);
          assert.ok(userPrompt.length <= 5500);

          const findings: Array<Record<string, unknown>> = [];
          if (userPrompt.includes('src/00_large.ts')) {
            // Emit duplicate unanchored finding across chunks of src/00_large.ts
            findings.push({
              severity: callIndex === 1 ? 'medium' : 'high',
              category: 'maintainability',
              filename: 'src/00_large.ts',
              line: null,
              message: 'Large file repeats configuration literals.',
              suggestion: 'Extract shared constants.',
              confidence: 'high',
            });
            if (userPrompt.includes('L2 + const bigLine1')) {
              findings.push({
                severity: 'high',
                category: 'security',
                filename: 'src/00_large.ts',
                line: 2,
                message: 'Hardcoded secret literal in diff.',
                suggestion: 'Move secret into env var.',
                confidence: 'high',
              });
            }
          }
          if (userPrompt.includes('src/mod22.ts')) {
            findings.push({
              severity: 'low',
              category: 'bug',
              filename: 'src/mod22.ts',
              line: 2,
              message: 'Missing boundary check.',
              suggestion: 'Validate value before use.',
              confidence: 'medium',
            });
          }

          return {
            finishReason: 'stop',
            usage: { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540 },
            content: JSON.stringify({ findings }),
          };
        },
      },
    }
  );

  assert.equal(res.status, 'success');
  if (res.status !== 'success') return;

  assert.ok(promptLengths.length >= 4);
  assert.equal(res.coverage.status, 'FULL');
  assert.equal(res.coverage.filesReceived, 23);
  assert.equal(res.coverage.filesReviewed, 23);
  assert.equal(res.coverage.filesSkippedByLimits, 0);
  // 2 distinct anchored findings (src/00_large.ts:2 and src/mod22.ts:2) + 1 deduplicated unanchored finding (upgraded to 'high')
  assert.equal(res.findings.length, 2);
  assert.equal(res.unanchored.length, 1);
  assert.equal(res.unanchored[0].severity, 'high');
  assert.equal(res.usage?.promptTokens, promptLengths.length * 500);
  assert.equal(res.usage?.totalTokens, promptLengths.length * 540);
});

test('Multi-batch handles single-file runtime 413 split, abort cancellation, and partial batch failure safely', async () => {
  // 1. Single oversized file hits 413 at runtime -> dynamically splits in half and succeeds
  const lines = Array.from({ length: 12 }, (_, i) => `+const item${i} = "${'z'.repeat(120)}";`);
  let singleCalls = 0;
  const singleSplitRes = await runPullRequestReview(
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pull_number: 102,
      title: 'Single large',
      files: [
        {
          filename: 'src/single.ts',
          status: 'modified',
          additions: 12,
          deletions: 0,
          changes: 12,
          patch: ['@@ -0,0 +1,12 @@', ...lines].join('\n'),
        },
      ],
    },
    {
      headSha: 'sha-single-413',
      config: baseConfig({ agentIds: ['security'], maxUserPromptCharsPerRequest: 10000 }),
      client: {
        async createChatCompletion() {
          singleCalls++;
          if (singleCalls === 1) {
            throw Object.assign(new Error('Request Entity Too Large'), { status: 413 });
          }
          return { finishReason: 'stop', content: '{"findings":[]}' };
        },
      },
    }
  );
  assert.equal(singleCalls, 3);
  assert.equal(singleSplitRes.status, 'success');
  if (singleSplitRes.status === 'success') {
    assert.equal(singleSplitRes.coverage.status, 'FULL');
  }

  // 2. AbortSignal cancels before batch 2
  const ac = new AbortController();
  const twoSmallFiles: ReviewInput['files'] = [
    { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n a\n+b' },
    { filename: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n c\n+d' },
  ];
  let abortBatchCalls = 0;
  const abortedRes = await runPullRequestReview(
    { owner: 'harshs45', repo: 'CodeSage-Test', pull_number: 103, title: 'Abort', files: twoSmallFiles },
    {
      headSha: 'sha-abort',
      signal: ac.signal,
      config: baseConfig({ agentIds: ['security'], maxFilesPerRequest: 1 }),
      client: {
        async createChatCompletion() {
          abortBatchCalls++;
          ac.abort();
          return { finishReason: 'stop', content: '{"findings":[]}' };
        },
      },
    }
  );
  assert.equal(abortBatchCalls, 1);
  assert.equal(abortedRes.status, 'failed');
  if (abortedRes.status === 'failed') assert.equal(abortedRes.errorCode, 'TIMEOUT');

  // 3. Batch 1 succeeds, batch 2 exhausts 5xx -> returns PARTIAL success preserving batch 1 coverage
  let partialCalls = 0;
  const partialRes = await runPullRequestReview(
    { owner: 'harshs45', repo: 'CodeSage-Test', pull_number: 104, title: 'Partial', files: twoSmallFiles },
    {
      headSha: 'sha-partial-batch',
      config: baseConfig({ agentIds: ['security'], maxFilesPerRequest: 1 }),
      client: {
        async createChatCompletion(params) {
          partialCalls++;
          if (params.messages[1].content.includes('src/a.ts')) {
            return {
              finishReason: 'stop',
              content: JSON.stringify({
                findings: [
                  {
                    severity: 'medium',
                    category: 'bug',
                    filename: 'src/a.ts',
                    line: 2,
                    message: 'Finding from batch 1.',
                    suggestion: 'Fix batch 1.',
                    confidence: 'high',
                  },
                ],
              }),
            };
          }
          throw new InternalServerError(503, {}, 'unavailable', new Headers());
        },
      },
    }
  );
  assert.equal(partialCalls, 4); // 1 call for batch 1 + 3 retry attempts for batch 2
  assert.equal(partialRes.status, 'success');
  if (partialRes.status === 'success') {
    assert.equal(partialRes.coverage.status, 'PARTIAL');
    assert.equal(partialRes.coverage.filesReviewed, 1);
    assert.equal(partialRes.coverage.filesSkippedByLimits, 1);
    assert.equal(partialRes.findings.length, 1);
  }
});
