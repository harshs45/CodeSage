import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  DEFAULT_JOB_ATTEMPTS,
  DEFAULT_JOB_MAX_AGE_MS,
  DEFAULT_WORKER_CONCURRENCY,
  DEFAULT_WORKER_DRAIN_DELAY_SEC,
  DEFAULT_WORKER_LOCK_DURATION_MS,
  DEFAULT_WORKER_REVIEW_DEADLINE_MS,
  DEFAULT_WORKER_SHUTDOWN_GRACE_MS,
  DEFAULT_WORKER_STALLED_INTERVAL_MS,
  loadApiConfig,
  loadWorkerConfig,
} from '../src/config';

const execFileAsync = promisify(execFile);

test('Phase 4 Item 1: loadApiConfig requires webhook secret, app ID, and REDIS_URL while never requiring worker secrets', () => {
  const apiEnv: NodeJS.ProcessEnv = {
    GITHUB_WEBHOOK_SECRET: 'whsec_test_123',
    GITHUB_APP_ID: '98765',
    REDIS_URL: 'rediss://default:super_secret_pw@redis.example.com:6380',
  };

  const config = loadApiConfig(apiEnv);
  assert.equal(config.port, 3000);
  assert.equal(config.githubWebhookSecret, 'whsec_test_123');
  assert.equal(config.githubAppId, '98765');
  assert.equal(config.redis.redisUrl, apiEnv.REDIS_URL);

  // Even in development, missing REDIS_URL fails fast and error never includes secrets
  assert.throws(
    () =>
      loadApiConfig({
        NODE_ENV: 'development',
        GITHUB_WEBHOOK_SECRET: 'secret_value_should_not_leak',
        GITHUB_APP_ID: '98765',
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /REDIS_URL/);
      assert.ok(!err.message.includes('secret_value_should_not_leak'));
      return true;
    }
  );

  // Missing multiple required variables names every missing variable
  assert.throws(
    () => loadApiConfig({ REDIS_URL: 'redis://127.0.0.1:6379' }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /GITHUB_WEBHOOK_SECRET/);
      assert.match(err.message, /GITHUB_APP_ID/);
      return true;
    }
  );
});

test('Phase 4 Item 1: loadWorkerConfig enforces required vars, normalizes private key, applies Phase 4 defaults, and validates bounds', () => {
  const config = loadWorkerConfig({
    GITHUB_APP_ID: '98765',
    GITHUB_PRIVATE_KEY: 'line1\\nline2\\nline3',
    GROQ_API_KEY: 'gsk_worker_secret_never_leak',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
  });

  assert.equal(config.githubAppId, '98765');
  assert.equal(config.githubPrivateKey, 'line1\nline2\nline3');
  assert.equal(config.groqModel, 'openai/gpt-oss-120b');
  assert.equal(config.groqTpmLimit, undefined);
  assert.equal(config.groqRpmLimit, undefined);
  assert.equal(config.workerConcurrency, DEFAULT_WORKER_CONCURRENCY);
  assert.equal(config.maxConcurrentModelCalls, 2);
  assert.equal(config.reviewDeadlineMs, DEFAULT_WORKER_REVIEW_DEADLINE_MS);
  assert.equal(config.workerLockDurationMs, DEFAULT_WORKER_LOCK_DURATION_MS);
  assert.equal(config.workerStalledIntervalMs, DEFAULT_WORKER_STALLED_INTERVAL_MS);
  assert.equal(config.workerDrainDelaySec, DEFAULT_WORKER_DRAIN_DELAY_SEC);
  assert.equal(config.jobMaxAgeMs, DEFAULT_JOB_MAX_AGE_MS);
  assert.equal(config.jobAttempts, DEFAULT_JOB_ATTEMPTS);
  assert.equal(config.workerShutdownGraceMs, DEFAULT_WORKER_SHUTDOWN_GRACE_MS);
  assert.ok(config.workerShutdownGraceMs < 8000);

  // Explicit GROQ_TPM_LIMIT and GROQ_RPM_LIMIT are parsed strictly
  const withLimits = loadWorkerConfig({
    GITHUB_APP_ID: '98765',
    GITHUB_PRIVATE_KEY: 'key',
    GROQ_API_KEY: 'gsk_test',
    GROQ_MODEL: 'openai/gpt-oss-120b',
    REDIS_URL: 'redis://127.0.0.1:6379',
    GROQ_TPM_LIMIT: '8000',
    GROQ_RPM_LIMIT: '30',
    WORKER_SHUTDOWN_GRACE_MS: '7500',
  });
  assert.equal(withLimits.groqTpmLimit, 8000);
  assert.equal(withLimits.groqRpmLimit, 30);
  assert.equal(withLimits.workerShutdownGraceMs, 7500);

  // Worker shutdown grace >= 8000 rejected to protect Windows console shutdown window
  assert.throws(
    () =>
      loadWorkerConfig({
        GITHUB_APP_ID: '98765',
        GITHUB_PRIVATE_KEY: 'key',
        GROQ_API_KEY: 'gsk_test',
        GROQ_MODEL: 'openai/gpt-oss-120b',
        REDIS_URL: 'redis://127.0.0.1:6379',
        WORKER_SHUTDOWN_GRACE_MS: '8500',
      }),
    /WORKER_SHUTDOWN_GRACE_MS/
  );

  // Missing required worker vars never default REDIS_URL to localhost and never leak secrets
  assert.throws(
    () =>
      loadWorkerConfig({
        NODE_ENV: 'development',
        GROQ_API_KEY: 'gsk_secret_should_not_appear',
      }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /GITHUB_APP_ID/);
      assert.match(err.message, /GITHUB_PRIVATE_KEY/);
      assert.match(err.message, /GROQ_MODEL/);
      assert.match(err.message, /REDIS_URL/);
      assert.ok(!err.message.includes('gsk_secret_should_not_appear'));
      return true;
    }
  );
});

test('Phase 4 Item 1: dist/worker.js fails fast cleanly when required worker env vars are missing', async () => {
  const workerEntry = path.resolve(process.cwd(), 'dist', 'worker.js');
  let failed = false;
  try {
    await execFileAsync(process.execPath, [workerEntry], {
      cwd: os.tmpdir(),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
      },
      timeout: 15000,
    });
  } catch (err) {
    failed = true;
    const stderr = (err as { stderr?: string }).stderr ?? '';
    assert.match(stderr, /GITHUB_APP_ID/);
    assert.match(stderr, /REDIS_URL/);
  }
  assert.equal(failed, true);
});
