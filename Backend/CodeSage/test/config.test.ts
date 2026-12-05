import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAppConfig } from '../src/config';

const VALID_ENV: NodeJS.ProcessEnv = {
  PORT: '4000',
  GITHUB_WEBHOOK_SECRET: 'test-webhook-secret',
  GITHUB_APP_ID: '4737427',
  GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nline1\\nline2\\n-----END RSA PRIVATE KEY-----',
  GROQ_API_KEY: 'gsk_test_key',
  GROQ_MODEL: 'test-model-id',
};

test('loadAppConfig parses valid environment and normalizes private key newlines', () => {
  const config = loadAppConfig(VALID_ENV);
  assert.equal(config.port, 4000);
  assert.equal(config.githubWebhookSecret, 'test-webhook-secret');
  assert.equal(config.githubAppId, '4737427');
  assert.equal(
    config.githubPrivateKey,
    '-----BEGIN RSA PRIVATE KEY-----\nline1\nline2\n-----END RSA PRIVATE KEY-----'
  );
  assert.equal(config.groqApiKey, 'gsk_test_key');
  assert.equal(config.groqModel, 'test-model-id');
  assert.equal(config.maxFilesPerReview, 30);
  assert.equal(config.maxUserPromptCharsPerRequest, 10000);
  assert.equal(config.maxFilesPerRequest, 6);
  assert.equal(config.maxRequestsPerReview, 12);
  assert.equal(config.maxConcurrentModelCalls, 2);
  assert.equal(config.maxReviewTokenBudget, 24000);
  assert.equal(config.maxReviewCostUsd, 0.25);
  assert.equal(config.maxConcurrentReviews, 2);
  assert.equal(config.shutdownGraceMs, 20000);
  assert.equal(config.checkRunEnabled, true);
  assert.equal(config.checkRunName, 'CodeSage Review');
  assert.equal(config.maxAnnotationsPerRun, 200);
  assert.equal(config.checkRunRequestTimeoutMs, 15000);
  assert.equal(config.checkRunPublishBudgetMs, 45000);
});

test('loadAppConfig parses Phase 2 Check Run overrides and validates CHECK_RUN_ENABLED', () => {
  const custom = loadAppConfig({
    ...VALID_ENV,
    CHECK_RUN_ENABLED: 'false',
    CHECK_RUN_NAME: 'Custom Check',
    MAX_ANNOTATIONS_PER_RUN: '150',
    SHUTDOWN_GRACE_MS: '15000',
  });
  assert.equal(custom.checkRunEnabled, false);
  assert.equal(custom.checkRunName, 'Custom Check');
  assert.equal(custom.maxAnnotationsPerRun, 150);
  assert.equal(custom.shutdownGraceMs, 15000);

  assert.throws(
    () => loadAppConfig({ ...VALID_ENV, CHECK_RUN_ENABLED: 'invalid' }),
    /CHECK_RUN_ENABLED/
  );
});

test('loadAppConfig defaults PORT to 3000 and does not require GITHUB_CLIENT_ID', () => {
  const { PORT: _omitted, ...envWithoutPort } = VALID_ENV;
  const config = loadAppConfig(envWithoutPort);
  assert.equal(config.port, 3000);
});

test('loadAppConfig fails fast when any required Phase 1 env var is missing', () => {
  const requiredKeys = [
    'GITHUB_WEBHOOK_SECRET',
    'GITHUB_APP_ID',
    'GITHUB_PRIVATE_KEY',
    'GROQ_API_KEY',
    'GROQ_MODEL',
  ] as const;

  for (const key of requiredKeys) {
    const partial = { ...VALID_ENV };
    delete partial[key];
    assert.throws(
      () => loadAppConfig(partial),
      (err: unknown) => err instanceof Error && err.message.includes(key)
    );
  }
});

test('loadAppConfig rejects invalid PORT and non-boolean GROQ_USE_JSON_MODE', () => {
  assert.throws(() => loadAppConfig({ ...VALID_ENV, PORT: '99999' }), /PORT/);
  assert.throws(() => loadAppConfig({ ...VALID_ENV, GROQ_USE_JSON_MODE: 'maybe' }), /GROQ_USE_JSON_MODE/);
});

// Harmless webhook-trigger verification test for Phase 2 live PR check
test('loadAppConfig trims CHECK_RUN_NAME and enforces 100-char max length', () => {
  const trimmed = loadAppConfig({ ...VALID_ENV, CHECK_RUN_NAME: '  CodeSage Advisory  ' });
  assert.equal(trimmed.checkRunName, 'CodeSage Advisory');

  assert.throws(
    () => loadAppConfig({ ...VALID_ENV, CHECK_RUN_NAME: 'x'.repeat(101) }),
    /CHECK_RUN_NAME/
  );
});

test('loadAppConfig parses optional multi-request batching overrides', () => {
  const custom = loadAppConfig({
    ...VALID_ENV,
    MAX_USER_PROMPT_CHARS_PER_REQUEST: '8000',
    MAX_FILES_PER_REQUEST: '4',
    MAX_REQUESTS_PER_REVIEW: '15',
    MAX_CONCURRENT_MODEL_CALLS: '2',
    MAX_REVIEW_TOKEN_BUDGET: '30000',
    MAX_REVIEW_COST_USD: '0.5',
    MODEL_INPUT_COST_PER_1M_TOKENS: '0.2',
    MODEL_OUTPUT_COST_PER_1M_TOKENS: '0.8',
  });
  assert.equal(custom.maxUserPromptCharsPerRequest, 8000);
  assert.equal(custom.maxFilesPerRequest, 4);
  assert.equal(custom.maxRequestsPerReview, 15);
  assert.equal(custom.maxConcurrentModelCalls, 2);
  assert.equal(custom.maxReviewTokenBudget, 30000);
  assert.equal(custom.maxReviewCostUsd, 0.5);
  assert.equal(custom.modelInputCostPer1MTokens, 0.2);
  assert.equal(custom.modelOutputCostPer1MTokens, 0.8);

  assert.throws(
    () => loadAppConfig({ ...VALID_ENV, MAX_REVIEW_TOKEN_BUDGET: '0' }),
    /MAX_REVIEW_TOKEN_BUDGET/
  );
  assert.throws(
    () => loadAppConfig({ ...VALID_ENV, MAX_REVIEW_COST_USD: '-1' }),
    /MAX_REVIEW_COST_USD/
  );
});
