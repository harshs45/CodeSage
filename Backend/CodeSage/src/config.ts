export const DEFAULT_LOCAL_REDIS_URL = 'redis://127.0.0.1:6379';
export const DEFAULT_QUEUE_NAME = 'codesage-reviews';
export const DEFAULT_ENQUEUE_TIMEOUT_MS = 3000;
export const DEFAULT_COMPLETED_JOB_RETENTION_SEC = 2 * 60 * 60;
export const DEFAULT_COMPLETED_JOB_MAX_COUNT = 200;
export const DEFAULT_FAILED_JOB_RETENTION_SEC = 3 * 24 * 60 * 60;
export const DEFAULT_FAILED_JOB_MAX_COUNT = 200;

export const DEFAULT_WORKER_CONCURRENCY = 1;
export const DEFAULT_QUEUE_GLOBAL_CONCURRENCY = 1;
export const DEFAULT_WORKER_REVIEW_DEADLINE_MS = 300_000;
export const DEFAULT_WORKER_LOCK_DURATION_MS = 90_000;
export const DEFAULT_WORKER_STALLED_INTERVAL_MS = 60_000;
export const DEFAULT_WORKER_DRAIN_DELAY_SEC = 30;
export const DEFAULT_JOB_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS = 30_000;
export const DEFAULT_MODEL_LEASE_TTL_MS = 90_000;
export const DEFAULT_PUBLISH_LOCK_TTL_MS = 60_000;
export const DEFAULT_JOB_ATTEMPTS = 3;
export const DEFAULT_JOB_BACKOFF_BASE_MS = 15_000;
export const DEFAULT_JOB_BACKOFF_MAX_MS = 120_000;
export const DEFAULT_RECONCILER_INTERVAL_MS = 300_000;
export const DEFAULT_RECONCILER_STALE_AGE_MS = 600_000;
export const DEFAULT_WORKER_SHUTDOWN_GRACE_MS = 7_000;
export const MAX_WORKER_SHUTDOWN_GRACE_MS = 7_999;
export const DEFAULT_WORKER_HEARTBEAT_TTL_SEC = 60;
export const DEFAULT_READY_CHECK_TIMEOUT_MS = 2_000;
export const DEFAULT_RECOVERY_MAX_DELIVERIES = 25;
export const DEFAULT_RECOVERY_LOOKBACK_HOURS = 72;
export const DEFAULT_DATABASE_POOL_MAX = 10;
export const DEFAULT_DATABASE_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_DATABASE_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS = 15_000;

export interface DatabaseConfig {
  databaseUrl: string;
  ssl?: boolean;
  poolMax: number;
  connectionTimeoutMs: number;
  idleTimeoutMs: number;
  statementTimeoutMs: number;
}

export interface RedisQueueConfig {
  redisUrl: string;
  queueName: string;
  queuePrefix?: string;
  enqueueTimeoutMs: number;
  completedJobRetentionSec: number;
  completedJobMaxCount: number;
  failedJobRetentionSec: number;
  failedJobMaxCount: number;
}

export interface ApiConfig {
  port: number;
  githubWebhookSecret: string;
  githubAppId: string;
  shutdownGraceMs: number;
  readyCheckTimeoutMs: number;
  workerHeartbeatTtlSec: number;
  redis: RedisQueueConfig;
  dashboardApiEnabled?: boolean;
  dashboardBindHost?: string;
  database?: DatabaseConfig;
}

export interface WorkerConfig {
  githubAppId: string;
  githubPrivateKey: string;
  groqApiKey: string;
  groqModel: string;
  groqUseJsonMode: boolean;
  groqTpmLimit?: number;
  groqRpmLimit?: number;
  maxFilesPerReview: number;
  maxCharsPerPatch: number;
  maxTotalCharsPerReview: number;
  maxUserPromptCharsPerRequest: number;
  maxFilesPerRequest: number;
  maxRequestsPerReview: number;
  maxModelOutputTokens: number;
  maxConcurrentModelCalls: number;
  maxReviewTokenBudget: number;
  maxReviewCostUsd: number;
  modelInputCostPer1MTokens: number;
  modelOutputCostPer1MTokens: number;
  groqRequestTimeoutMs: number;
  reviewDeadlineMs: number;
  maxRateLimitCooldownMs: number;
  modelLeaseTtlMs: number;
  publishLockTtlMs: number;
  checkRunEnabled: boolean;
  checkRunName: string;
  maxAnnotationsPerRun: number;
  checkRunRequestTimeoutMs: number;
  checkRunPublishBudgetMs: number;
  workerConcurrency: number;
  queueGlobalConcurrency: number;
  jobAttempts: number;
  jobBackoffBaseMs: number;
  jobBackoffMaxMs: number;
  workerLockDurationMs: number;
  workerStalledIntervalMs: number;
  workerDrainDelaySec: number;
  jobMaxAgeMs: number;
  reconcilerIntervalMs: number;
  reconcilerStaleAgeMs: number;
  workerShutdownGraceMs: number;
  workerHeartbeatTtlSec: number;
  recoveryMaxDeliveries: number;
  recoveryLookbackHours: number;
  redis: RedisQueueConfig;
  database?: DatabaseConfig;
}

export interface AppConfig {
  port: number;
  githubWebhookSecret: string;
  githubAppId: string;
  githubPrivateKey: string;
  groqApiKey: string;
  groqModel: string;
  groqUseJsonMode: boolean;
  maxFilesPerReview: number;
  maxCharsPerPatch: number;
  maxTotalCharsPerReview: number;
  maxUserPromptCharsPerRequest: number;
  maxFilesPerRequest: number;
  maxRequestsPerReview: number;
  maxModelOutputTokens: number;
  maxConcurrentModelCalls: number;
  maxReviewTokenBudget: number;
  maxReviewCostUsd: number;
  modelInputCostPer1MTokens: number;
  modelOutputCostPer1MTokens: number;
  groqRequestTimeoutMs: number;
  reviewDeadlineMs: number;
  maxConcurrentReviews: number;
  maxQueuedReviews: number;
  deliveryCacheTtlMs: number;
  deliveryCacheMaxSize: number;
  shutdownGraceMs: number;
  checkRunEnabled: boolean;
  checkRunName: string;
  maxAnnotationsPerRun: number;
  checkRunRequestTimeoutMs: number;
  checkRunPublishBudgetMs: number;
}

function requireNonEmptyEnv(env: NodeJS.ProcessEnv, name: string, missing: string[]): string {
  const raw = env[name];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    missing.push(name);
    return '';
  }
  return raw.trim();
}

function parsePositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  maxValue?: number
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || (maxValue !== undefined && parsed > maxValue)) {
    throw new Error(`Invalid configuration for ${name}: expected a positive integer${maxValue ? ` <= ${maxValue}` : ''}.`);
  }
  return parsed;
}

function parseFiniteNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  allowZero: boolean
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const parsed = Number(raw);
  const valid = Number.isFinite(parsed) && (allowZero ? parsed >= 0 : parsed > 0);
  if (!valid) {
    throw new Error(
      `Invalid configuration for ${name}: expected a finite ${allowZero ? 'non-negative' : 'positive'} number.`
    );
  }
  return parsed;
}

function parseBooleanEnv(env: NodeJS.ProcessEnv, name: string, defaultValue: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`Invalid configuration for ${name}: expected "true" or "false".`);
}

function parseNonEmptyOptionalString(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: string,
  maxLength = 100
): string {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLength) {
    throw new Error(`Invalid configuration for ${name}: max length is ${maxLength} characters.`);
  }
  return trimmed;
}

/**
 * Loads and validates all Phase 1 & Phase 2 environment variables without probing external services.
 * Never includes secret values in thrown errors.
 */
export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const missing: string[] = [];

  const githubWebhookSecret = requireNonEmptyEnv(env, 'GITHUB_WEBHOOK_SECRET', missing);
  const githubAppId = requireNonEmptyEnv(env, 'GITHUB_APP_ID', missing);
  const rawPrivateKey = requireNonEmptyEnv(env, 'GITHUB_PRIVATE_KEY', missing);
  const groqApiKey = requireNonEmptyEnv(env, 'GROQ_API_KEY', missing);
  const groqModel = requireNonEmptyEnv(env, 'GROQ_MODEL', missing);

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return {
    port: parsePositiveInt(env, 'PORT', 3000, 65535),
    githubWebhookSecret,
    githubAppId,
    githubPrivateKey: rawPrivateKey.replace(/\\n/g, '\n'),
    groqApiKey,
    groqModel,
    groqUseJsonMode: parseBooleanEnv(env, 'GROQ_USE_JSON_MODE', true),
    maxFilesPerReview: parsePositiveInt(env, 'MAX_FILES_PER_REVIEW', 30),
    maxCharsPerPatch: parsePositiveInt(env, 'MAX_CHARS_PER_PATCH', 12000),
    maxTotalCharsPerReview: parsePositiveInt(env, 'MAX_TOTAL_CHARS_PER_REVIEW', 60000),
    maxUserPromptCharsPerRequest: parsePositiveInt(env, 'MAX_USER_PROMPT_CHARS_PER_REQUEST', 10000),
    maxFilesPerRequest: parsePositiveInt(env, 'MAX_FILES_PER_REQUEST', 6),
    maxRequestsPerReview: parsePositiveInt(env, 'MAX_REQUESTS_PER_REVIEW', 12),
    maxModelOutputTokens: parsePositiveInt(env, 'MAX_MODEL_OUTPUT_TOKENS', 4096),
    maxConcurrentModelCalls: parsePositiveInt(env, 'MAX_CONCURRENT_MODEL_CALLS', 2, 16),
    maxReviewTokenBudget: parsePositiveInt(env, 'MAX_REVIEW_TOKEN_BUDGET', 24000),
    maxReviewCostUsd: parseFiniteNumber(env, 'MAX_REVIEW_COST_USD', 0.25, false),
    modelInputCostPer1MTokens: parseFiniteNumber(env, 'MODEL_INPUT_COST_PER_1M_TOKENS', 0.15, true),
    modelOutputCostPer1MTokens: parseFiniteNumber(env, 'MODEL_OUTPUT_COST_PER_1M_TOKENS', 0.6, true),
    groqRequestTimeoutMs: parsePositiveInt(env, 'GROQ_REQUEST_TIMEOUT_MS', 60000),
    reviewDeadlineMs: parsePositiveInt(env, 'REVIEW_DEADLINE_MS', 180000),
    maxConcurrentReviews: parsePositiveInt(env, 'MAX_CONCURRENT_REVIEWS', 2),
    maxQueuedReviews: parsePositiveInt(env, 'MAX_QUEUED_REVIEWS', 10),
    deliveryCacheTtlMs: parsePositiveInt(env, 'DELIVERY_CACHE_TTL_MS', 3600000),
    deliveryCacheMaxSize: parsePositiveInt(env, 'DELIVERY_CACHE_MAX_SIZE', 1000),
    shutdownGraceMs: parsePositiveInt(env, 'SHUTDOWN_GRACE_MS', 20000),
    checkRunEnabled: parseBooleanEnv(env, 'CHECK_RUN_ENABLED', true),
    checkRunName: parseNonEmptyOptionalString(env, 'CHECK_RUN_NAME', 'CodeSage Review', 100),
    maxAnnotationsPerRun: parsePositiveInt(env, 'MAX_ANNOTATIONS_PER_RUN', 200),
    checkRunRequestTimeoutMs: parsePositiveInt(env, 'CHECK_RUN_REQUEST_TIMEOUT_MS', 15000),
    checkRunPublishBudgetMs: parsePositiveInt(env, 'CHECK_RUN_PUBLISH_BUDGET_MS', 45000),
  };
}

function parseSafeRedisIdentifier(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: string | undefined,
  maxLength: number
): string | undefined {
  const raw = env[name];
  const value = raw !== undefined && raw.trim() !== '' ? raw.trim() : defaultValue;
  if (value === undefined) {
    return undefined;
  }
  if (value.length > maxLength) {
    throw new Error(`Invalid configuration for ${name}: max length is ${maxLength} characters.`);
  }
  if (value.includes(':') || !/^[a-zA-Z0-9._-]+$/.test(value)) {
    throw new Error(
      `Invalid configuration for ${name}: expected [a-zA-Z0-9._-] without colons.`
    );
  }
  return value;
}

function parseOptionalPositiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  maxValue?: number
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || (maxValue !== undefined && parsed > maxValue)) {
    throw new Error(
      `Invalid configuration for ${name}: expected a positive integer${maxValue ? ` <= ${maxValue}` : ''}.`
    );
  }
  return parsed;
}

/**
 * Loads process-aware Redis and BullMQ queue settings without modifying or breaking
 * existing Phase 1-3 in-process startup. Requires REDIS_URL unless requireRedisUrl is explicitly false
 * (for tests and verify:redis only). Never includes credentials in errors.
 */
export function loadRedisQueueConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { requireRedisUrl?: boolean; defaultRedisUrl?: string } = {}
): RedisQueueConfig {
  const requireRedisUrl = options.requireRedisUrl ?? true;
  const rawUrl = env.REDIS_URL?.trim();

  let redisUrl: string;
  if (rawUrl && rawUrl.length > 0) {
    redisUrl = rawUrl;
  } else if (requireRedisUrl) {
    throw new Error('Missing required environment variables: REDIS_URL');
  } else {
    redisUrl = options.defaultRedisUrl ?? DEFAULT_LOCAL_REDIS_URL;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(redisUrl);
  } catch {
    throw new Error(
      'Invalid configuration for REDIS_URL: expected a valid redis:// or rediss:// URL.'
    );
  }

  if (
    (parsedUrl.protocol !== 'redis:' && parsedUrl.protocol !== 'rediss:') ||
    !parsedUrl.hostname
  ) {
    throw new Error(
      'Invalid configuration for REDIS_URL: protocol must be redis:// or rediss:// with a non-empty host.'
    );
  }

  const queueName = parseSafeRedisIdentifier(env, 'QUEUE_NAME', DEFAULT_QUEUE_NAME, 80)!;
  const queuePrefix = parseSafeRedisIdentifier(env, 'QUEUE_PREFIX', undefined, 60);

  return {
    redisUrl,
    queueName,
    ...(queuePrefix !== undefined ? { queuePrefix } : {}),
    enqueueTimeoutMs: parsePositiveInt(env, 'ENQUEUE_TIMEOUT_MS', DEFAULT_ENQUEUE_TIMEOUT_MS, 9000),
    completedJobRetentionSec: parsePositiveInt(
      env,
      'COMPLETED_JOB_RETENTION_SEC',
      DEFAULT_COMPLETED_JOB_RETENTION_SEC
    ),
    completedJobMaxCount: parsePositiveInt(
      env,
      'COMPLETED_JOB_MAX_COUNT',
      DEFAULT_COMPLETED_JOB_MAX_COUNT
    ),
    failedJobRetentionSec: parsePositiveInt(
      env,
      'FAILED_JOB_RETENTION_SEC',
      DEFAULT_FAILED_JOB_RETENTION_SEC
    ),
    failedJobMaxCount: parsePositiveInt(
      env,
      'FAILED_JOB_MAX_COUNT',
      DEFAULT_FAILED_JOB_MAX_COUNT
    ),
  };
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

/**
 * Loads configuration for the Render HTTP webhook/health API process.
 * Intentionally never requires or reads GITHUB_PRIVATE_KEY or GROQ_API_KEY.
 */
export function loadApiConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const missing: string[] = [];

  const githubWebhookSecret = requireNonEmptyEnv(env, 'GITHUB_WEBHOOK_SECRET', missing);
  const githubAppId = requireNonEmptyEnv(env, 'GITHUB_APP_ID', missing);

  let redis: RedisQueueConfig | undefined;
  if (!env.REDIS_URL || env.REDIS_URL.trim().length === 0) {
    missing.push('REDIS_URL');
  } else {
    redis = loadRedisQueueConfig(env, { requireRedisUrl: true });
  }

  const dashboardApiEnabled = parseBooleanEnv(env, 'DASHBOARD_API_ENABLED', false);
  let dashboardBindHost: string | undefined;
  let database: DatabaseConfig | undefined;

  if (dashboardApiEnabled) {
    const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
    const isRenderEnv = env.RENDER?.trim().toLowerCase() === 'true' || Boolean(env.RENDER_SERVICE_ID?.trim());
    if (nodeEnv === 'production' || isRenderEnv) {
      throw new Error(
        'DASHBOARD_API_ENABLED cannot be enabled in production or Render environments (local development only).'
      );
    }

    const rawBindHost = env.API_HOST?.trim() || '127.0.0.1';
    if (!isLoopbackHost(rawBindHost)) {
      throw new Error(
        'DASHBOARD_API_ENABLED=true requires API_HOST to be a loopback address (127.0.0.1, localhost, or ::1).'
      );
    }
    dashboardBindHost = rawBindHost;

    if (!env.DATABASE_URL || env.DATABASE_URL.trim().length === 0) {
      missing.push('DATABASE_URL');
    } else {
      database = loadDatabaseConfig(env, { requireDatabaseUrl: true });
    }
  }

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  return {
    port: parsePositiveInt(env, 'PORT', 3000, 65535),
    githubWebhookSecret,
    githubAppId,
    shutdownGraceMs: parsePositiveInt(env, 'SHUTDOWN_GRACE_MS', 20000),
    readyCheckTimeoutMs: parsePositiveInt(env, 'READY_CHECK_TIMEOUT_MS', DEFAULT_READY_CHECK_TIMEOUT_MS, 10000),
    workerHeartbeatTtlSec: parsePositiveInt(env, 'WORKER_HEARTBEAT_TTL_SEC', DEFAULT_WORKER_HEARTBEAT_TTL_SEC, 600),
    redis: redis!,
    ...(dashboardApiEnabled ? { dashboardApiEnabled: true } : { dashboardApiEnabled: false }),
    ...(dashboardBindHost !== undefined ? { dashboardBindHost } : {}),
    ...(database !== undefined ? { database } : {}),
  };
}

function parseOptionalBooleanEnv(
  env: NodeJS.ProcessEnv,
  name: string
): boolean | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'no') {
    return false;
  }
  throw new Error(`Invalid configuration for ${name}: expected "true" or "false".`);
}

export function loadDatabaseConfig(
  env: NodeJS.ProcessEnv = process.env,
  options: { requireDatabaseUrl?: boolean } = {}
): DatabaseConfig | undefined {
  const requireDatabaseUrl = options.requireDatabaseUrl ?? true;
  const rawUrl = env.DATABASE_URL?.trim();

  if (!rawUrl || rawUrl.length === 0) {
    if (requireDatabaseUrl) {
      throw new Error('Missing required environment variables: DATABASE_URL');
    }
    return undefined;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(
      'Invalid configuration for DATABASE_URL: expected a valid postgres:// or postgresql:// URL.'
    );
  }

  if (
    (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') ||
    !parsedUrl.hostname
  ) {
    throw new Error(
      'Invalid configuration for DATABASE_URL: protocol must be postgres:// or postgresql:// with a non-empty host.'
    );
  }

  return {
    databaseUrl: rawUrl,
    ssl: parseOptionalBooleanEnv(env, 'DATABASE_SSL'),
    poolMax: parsePositiveInt(env, 'DATABASE_POOL_MAX', DEFAULT_DATABASE_POOL_MAX, 50),
    connectionTimeoutMs: parsePositiveInt(
      env,
      'DATABASE_CONNECT_TIMEOUT_MS',
      DEFAULT_DATABASE_CONNECT_TIMEOUT_MS,
      60000
    ),
    idleTimeoutMs: parsePositiveInt(
      env,
      'DATABASE_IDLE_TIMEOUT_MS',
      DEFAULT_DATABASE_IDLE_TIMEOUT_MS,
      300000
    ),
    statementTimeoutMs: parsePositiveInt(
      env,
      'DATABASE_STATEMENT_TIMEOUT_MS',
      DEFAULT_DATABASE_STATEMENT_TIMEOUT_MS,
      120000
    ),
  };
}

/**
 * Loads configuration for the local Windows BullMQ worker process and recovery scripts.
 * Never logs or includes secret values in error messages.
 */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const missing: string[] = [];

  const githubAppId = requireNonEmptyEnv(env, 'GITHUB_APP_ID', missing);
  const rawPrivateKey = requireNonEmptyEnv(env, 'GITHUB_PRIVATE_KEY', missing);
  const groqApiKey = requireNonEmptyEnv(env, 'GROQ_API_KEY', missing);
  const groqModel = requireNonEmptyEnv(env, 'GROQ_MODEL', missing);

  let redis: RedisQueueConfig | undefined;
  if (!env.REDIS_URL || env.REDIS_URL.trim().length === 0) {
    missing.push('REDIS_URL');
  } else {
    redis = loadRedisQueueConfig(env, { requireRedisUrl: true });
  }

  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  }

  const jobBackoffBaseMs = parsePositiveInt(env, 'JOB_BACKOFF_BASE_MS', DEFAULT_JOB_BACKOFF_BASE_MS);
  const jobBackoffMaxMs = parsePositiveInt(env, 'JOB_BACKOFF_MAX_MS', DEFAULT_JOB_BACKOFF_MAX_MS);
  if (jobBackoffMaxMs < jobBackoffBaseMs) {
    throw new Error(
      'Invalid configuration for JOB_BACKOFF_MAX_MS: must be >= JOB_BACKOFF_BASE_MS.'
    );
  }

  return {
    githubAppId,
    githubPrivateKey: rawPrivateKey.replace(/\\n/g, '\n'),
    groqApiKey,
    groqModel,
    groqUseJsonMode: parseBooleanEnv(env, 'GROQ_USE_JSON_MODE', true),
    groqTpmLimit: parseOptionalPositiveInt(env, 'GROQ_TPM_LIMIT'),
    groqRpmLimit: parseOptionalPositiveInt(env, 'GROQ_RPM_LIMIT'),
    maxFilesPerReview: parsePositiveInt(env, 'MAX_FILES_PER_REVIEW', 30),
    maxCharsPerPatch: parsePositiveInt(env, 'MAX_CHARS_PER_PATCH', 12000),
    maxTotalCharsPerReview: parsePositiveInt(env, 'MAX_TOTAL_CHARS_PER_REVIEW', 60000),
    maxUserPromptCharsPerRequest: parsePositiveInt(env, 'MAX_USER_PROMPT_CHARS_PER_REQUEST', 10000),
    maxFilesPerRequest: parsePositiveInt(env, 'MAX_FILES_PER_REQUEST', 6),
    maxRequestsPerReview: parsePositiveInt(env, 'MAX_REQUESTS_PER_REVIEW', 12),
    maxModelOutputTokens: parsePositiveInt(env, 'MAX_MODEL_OUTPUT_TOKENS', 4096),
    maxConcurrentModelCalls: parsePositiveInt(env, 'MAX_CONCURRENT_MODEL_CALLS', 2, 16),
    maxReviewTokenBudget: parsePositiveInt(env, 'MAX_REVIEW_TOKEN_BUDGET', 24000),
    maxReviewCostUsd: parseFiniteNumber(env, 'MAX_REVIEW_COST_USD', 0.25, false),
    modelInputCostPer1MTokens: parseFiniteNumber(env, 'MODEL_INPUT_COST_PER_1M_TOKENS', 0.15, true),
    modelOutputCostPer1MTokens: parseFiniteNumber(env, 'MODEL_OUTPUT_COST_PER_1M_TOKENS', 0.6, true),
    groqRequestTimeoutMs: parsePositiveInt(env, 'GROQ_REQUEST_TIMEOUT_MS', 60000),
    reviewDeadlineMs: parsePositiveInt(env, 'REVIEW_DEADLINE_MS', DEFAULT_WORKER_REVIEW_DEADLINE_MS),
    maxRateLimitCooldownMs: parsePositiveInt(
      env,
      'MAX_RATE_LIMIT_COOLDOWN_MS',
      DEFAULT_MAX_RATE_LIMIT_COOLDOWN_MS
    ),
    modelLeaseTtlMs: parsePositiveInt(env, 'MODEL_LEASE_TTL_MS', DEFAULT_MODEL_LEASE_TTL_MS),
    publishLockTtlMs: parsePositiveInt(env, 'PUBLISH_LOCK_TTL_MS', DEFAULT_PUBLISH_LOCK_TTL_MS),
    checkRunEnabled: parseBooleanEnv(env, 'CHECK_RUN_ENABLED', true),
    checkRunName: parseNonEmptyOptionalString(env, 'CHECK_RUN_NAME', 'CodeSage Review', 100),
    maxAnnotationsPerRun: parsePositiveInt(env, 'MAX_ANNOTATIONS_PER_RUN', 200),
    checkRunRequestTimeoutMs: parsePositiveInt(env, 'CHECK_RUN_REQUEST_TIMEOUT_MS', 15000),
    checkRunPublishBudgetMs: parsePositiveInt(env, 'CHECK_RUN_PUBLISH_BUDGET_MS', 45000),
    workerConcurrency: parsePositiveInt(env, 'WORKER_CONCURRENCY', DEFAULT_WORKER_CONCURRENCY, 10),
    queueGlobalConcurrency: parsePositiveInt(
      env,
      'QUEUE_GLOBAL_CONCURRENCY',
      DEFAULT_QUEUE_GLOBAL_CONCURRENCY,
      10
    ),
    jobAttempts: parsePositiveInt(env, 'JOB_ATTEMPTS', DEFAULT_JOB_ATTEMPTS, 10),
    jobBackoffBaseMs,
    jobBackoffMaxMs,
    workerLockDurationMs: parsePositiveInt(
      env,
      'WORKER_LOCK_DURATION_MS',
      DEFAULT_WORKER_LOCK_DURATION_MS
    ),
    workerStalledIntervalMs: parsePositiveInt(
      env,
      'WORKER_STALLED_INTERVAL_MS',
      DEFAULT_WORKER_STALLED_INTERVAL_MS
    ),
    workerDrainDelaySec: parsePositiveInt(
      env,
      'WORKER_DRAIN_DELAY_SEC',
      DEFAULT_WORKER_DRAIN_DELAY_SEC,
      300
    ),
    jobMaxAgeMs: parsePositiveInt(env, 'JOB_MAX_AGE_MS', DEFAULT_JOB_MAX_AGE_MS),
    reconcilerIntervalMs: parsePositiveInt(
      env,
      'RECONCILER_INTERVAL_MS',
      DEFAULT_RECONCILER_INTERVAL_MS
    ),
    reconcilerStaleAgeMs: parsePositiveInt(
      env,
      'RECONCILER_STALE_AGE_MS',
      DEFAULT_RECONCILER_STALE_AGE_MS
    ),
    workerShutdownGraceMs: parsePositiveInt(
      env,
      'WORKER_SHUTDOWN_GRACE_MS',
      DEFAULT_WORKER_SHUTDOWN_GRACE_MS,
      MAX_WORKER_SHUTDOWN_GRACE_MS
    ),
    workerHeartbeatTtlSec: parsePositiveInt(
      env,
      'WORKER_HEARTBEAT_TTL_SEC',
      DEFAULT_WORKER_HEARTBEAT_TTL_SEC,
      600
    ),
    recoveryMaxDeliveries: parsePositiveInt(
      env,
      'RECOVERY_MAX_DELIVERIES',
      DEFAULT_RECOVERY_MAX_DELIVERIES,
      200
    ),
    recoveryLookbackHours: parsePositiveInt(
      env,
      'RECOVERY_LOOKBACK_HOURS',
      DEFAULT_RECOVERY_LOOKBACK_HOURS,
      72
    ),
    redis: redis!,
    database: loadDatabaseConfig(env, { requireDatabaseUrl: false }),
  };
}
