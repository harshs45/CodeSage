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
