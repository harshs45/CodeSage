import crypto from 'node:crypto';
import { JobsOptions, Queue } from 'bullmq';
import Redis from 'ioredis';
import { RedisQueueConfig } from '../config';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  redactRedisUrl,
  RedisLogger,
} from '../redis/connection';
import { sanitizeSingleLine } from '../sanitizer';
import { registerPrSupersedeHint } from './supersedeRegistry';

export const REVIEW_JOB_SCHEMA_VERSION = 1 as const;
export const REVIEW_JOB_NAME = 'review-pull-request' as const;
export const DEFAULT_JOB_ATTEMPTS = 3;
export const DEFAULT_JOB_BACKOFF_DELAY_MS = 5000;
export const DEFAULT_JOB_BACKOFF_JITTER = 0.25;

export interface ReviewJobPayload {
  schemaVersion: 1;
  installationId: number;
  repositoryOwner: string;
  repositoryName: string;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
  deliveryId: string;
  correlationId?: string;
}

export type EnqueueReviewOutcome =
  | { outcome: 'enqueued'; jobId: string; supersededJobIds?: string[] }
  | { outcome: 'duplicate'; jobId: string; existingState: string }
  | { outcome: 'requeued'; jobId: string; existingState: 'failed'; supersededJobIds?: string[] }
  | { outcome: 'ignored_completed'; jobId: string; existingState: 'completed' };

export class ReviewJobValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewJobValidationError';
  }
}

export class QueueUnavailableError extends Error {
  readonly causeCode?: string;

  constructor(message: string, causeCode?: string) {
    super(message);
    this.name = 'QueueUnavailableError';
    this.causeCode = causeCode;
  }
}

const ALLOWED_PAYLOAD_KEYS = new Set<string>([
  'schemaVersion',
  'installationId',
  'repositoryOwner',
  'repositoryName',
  'repositoryId',
  'pullRequestNumber',
  'headSha',
  'deliveryId',
  'correlationId',
]);

const SHA_HEX_REGEX = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const REPO_SEGMENT_REGEX = /^[a-zA-Z0-9._-]+$/;
const HEADER_TOKEN_REGEX = /^[^\s\x00-\x1f\x7f]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertPositiveSafeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ReviewJobValidationError(`Invalid ${field}: expected positive integer.`);
  }
  return value;
}

function assertRepoSegment(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ReviewJobValidationError(`Invalid ${field}: expected string.`);
  }
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 100 ||
    trimmed === '.' ||
    trimmed === '..' ||
    !REPO_SEGMENT_REGEX.test(trimmed)
  ) {
    throw new ReviewJobValidationError(
      `Invalid ${field}: expected safe non-empty identifier (<= 100 chars).`
    );
  }
  return trimmed;
}

function assertTokenId(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ReviewJobValidationError(`Invalid ${field}: expected string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || !HEADER_TOKEN_REGEX.test(trimmed)) {
    throw new ReviewJobValidationError(
      `Invalid ${field}: expected non-empty token string (<= 128 chars, no whitespace).`
    );
  }
  return trimmed;
}

/**
 * Strictly validates review job payloads at runtime, rejecting any unknown/extra fields
 * so source code, diffs, tokens, or secrets cannot enter Redis.
 */
export function validateReviewJobPayload(raw: unknown): ReviewJobPayload {
  if (!isPlainObject(raw)) {
    throw new ReviewJobValidationError('Review job payload must be a plain object.');
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_PAYLOAD_KEYS.has(key)) {
      throw new ReviewJobValidationError(`Unexpected extra field in review job payload: ${key}`);
    }
  }

  if (raw.schemaVersion !== REVIEW_JOB_SCHEMA_VERSION) {
    throw new ReviewJobValidationError(
      `Unsupported or missing review job schemaVersion (expected ${REVIEW_JOB_SCHEMA_VERSION}).`
    );
  }

  const installationId = assertPositiveSafeInteger(raw.installationId, 'installationId');
  const repositoryOwner = assertRepoSegment(raw.repositoryOwner, 'repositoryOwner');
  const repositoryName = assertRepoSegment(raw.repositoryName, 'repositoryName');
  const repositoryId = assertPositiveSafeInteger(raw.repositoryId, 'repositoryId');
  const pullRequestNumber = assertPositiveSafeInteger(raw.pullRequestNumber, 'pullRequestNumber');

  if (typeof raw.headSha !== 'string') {
    throw new ReviewJobValidationError('Invalid headSha: expected string.');
  }
  const normalizedSha = raw.headSha.trim().toLowerCase();
  if (!SHA_HEX_REGEX.test(normalizedSha)) {
    throw new ReviewJobValidationError('Invalid headSha: expected 40 or 64 hexadecimal characters.');
  }

  const deliveryId = assertTokenId(raw.deliveryId, 'deliveryId');
  let correlationId: string | undefined;
  if ('correlationId' in raw && raw.correlationId !== undefined) {
    correlationId = assertTokenId(raw.correlationId, 'correlationId');
  }

  return {
    schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
    installationId,
    repositoryOwner,
    repositoryName,
    repositoryId,
    pullRequestNumber,
    headSha: normalizedSha,
    deliveryId,
    ...(correlationId !== undefined ? { correlationId } : {}),
  };
}

/**
 * Generates a deterministic, tenant-safe BullMQ custom job ID:
 * `"r_" + sha256(installationId + ":" + repositoryId + ":" + pullRequestNumber + ":" + headSha)`.
 * Contains no colons and is never integer-parseable (BullMQ 6.x custom jobId rules).
 */
export function buildReviewJobId(params: {
  installationId: number;
  repositoryId: number;
  pullRequestNumber: number;
  headSha: string;
}): string {
  const installationId = assertPositiveSafeInteger(params.installationId, 'installationId');
  const repositoryId = assertPositiveSafeInteger(params.repositoryId, 'repositoryId');
  const pullRequestNumber = assertPositiveSafeInteger(params.pullRequestNumber, 'pullRequestNumber');

  if (typeof params.headSha !== 'string') {
    throw new ReviewJobValidationError('Invalid headSha: expected string.');
  }
  const normalizedSha = params.headSha.trim().toLowerCase();
  if (!SHA_HEX_REGEX.test(normalizedSha)) {
    throw new ReviewJobValidationError('Invalid headSha: expected 40 or 64 hexadecimal characters.');
  }

  const tuple = `${installationId}:${repositoryId}:${pullRequestNumber}:${normalizedSha}`;
  const digest = crypto.createHash('sha256').update(tuple, 'utf8').digest('hex');
  return `r_${digest}`;
}

export function buildDefaultReviewJobOptions(
  config: Pick<
    RedisQueueConfig,
    | 'completedJobRetentionSec'
    | 'completedJobMaxCount'
    | 'failedJobRetentionSec'
    | 'failedJobMaxCount'
  >,
  jobId?: string
): JobsOptions {
  return {
    ...(jobId ? { jobId } : {}),
    attempts: DEFAULT_JOB_ATTEMPTS,
    backoff: {
      type: 'exponential',
      delay: DEFAULT_JOB_BACKOFF_DELAY_MS,
      jitter: DEFAULT_JOB_BACKOFF_JITTER,
    },
    removeOnComplete: {
      age: config.completedJobRetentionSec,
      count: config.completedJobMaxCount,
    },
    removeOnFail: {
      age: config.failedJobRetentionSec,
      count: config.failedJobMaxCount,
    },
  };
}

export type ReviewBullQueue = Queue<ReviewJobPayload, unknown, typeof REVIEW_JOB_NAME>;

export interface ReviewQueueHandle {
  queue: ReviewBullQueue;
  connection: Redis;
  config: RedisQueueConfig;
  close: () => Promise<void>;
}

/**
 * Creates a fail-fast BullMQ Queue + producer Redis connection with clean shutdown.
 */
export function createReviewQueue(
  config: RedisQueueConfig,
  options: { redisUrl?: string; logger?: RedisLogger } = {}
): ReviewQueueHandle {
  const connection = createRedisProducerConnection({
    redisUrl: options.redisUrl ?? config.redisUrl,
    enqueueTimeoutMs: config.enqueueTimeoutMs,
    logger: options.logger,
  });

  const queue: ReviewBullQueue = new Queue<ReviewJobPayload, unknown, typeof REVIEW_JOB_NAME>(
    config.queueName,
    {
      connection,
      ...(config.queuePrefix ? { prefix: config.queuePrefix } : {}),
      defaultJobOptions: buildDefaultReviewJobOptions(config),
    }
  );

  queue.on('error', (err: unknown) => {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = sanitizeSingleLine(redactRedisUrl(rawMsg), 250);
    options.logger?.error?.(`BullMQ review queue error: ${safeMsg}`);
  });

  return {
    queue,
    connection,
    config,
    async close(): Promise<void> {
      try {
        await queue.close();
      } catch {
        // Proceed to close the underlying Redis connection cleanly.
      }
      await closeRedisConnection(connection);
    },
  };
}

function toQueueUnavailableError(err: unknown, fallbackMessage: string): QueueUnavailableError {
  if (err instanceof QueueUnavailableError) {
    return err;
  }
  const e = err as { code?: unknown; message?: unknown } | null;
  const causeCode = typeof e?.code === 'string' ? e.code : undefined;
  const rawMsg = err instanceof Error ? err.message : fallbackMessage;
  const safeMsg = sanitizeSingleLine(redactRedisUrl(rawMsg), 250) || fallbackMessage;
  return new QueueUnavailableError(safeMsg, causeCode);
}

async function runWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new QueueUnavailableError(`Queue operation timed out after ${timeoutMs}ms.`, 'ETIMEDOUT'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function invalidateOlderPendingJobs(
  handle: Pick<ReviewQueueHandle, 'queue' | 'config'> & { connection?: Redis },
  payload: ReviewJobPayload,
  jobId: string
): Promise<string[]> {
  const redis = handle.connection;
  if (!redis) {
    return [];
  }

  const registration = await registerPrSupersedeHint(
    redis,
    handle.config,
    {
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      pullRequestNumber: payload.pullRequestNumber,
    },
    payload.headSha,
    jobId
  );

  const removedJobIds: string[] = [];
  for (const staleJobId of registration.stalePendingJobIds) {
    try {
      const staleJob = await handle.queue.getJob(staleJobId);
      if (!staleJob) {
        continue;
      }
      const state = await staleJob.getState();
      // Only remove waiting/delayed/prioritized jobs; active jobs check GitHub head SHA authoritatively.
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
        await staleJob.remove();
        removedJobIds.push(staleJobId);
      }
    } catch {
      // Ignore if job transitioned to active concurrently; worker's authoritative GitHub check handles it.
    }
  }

  return removedJobIds;
}

/**
 * Validates and safely enqueues a review job with deterministic identity, duplicate/completed
 * deduplication, failed-job recovery, PR supersede hint updates, and fail-fast Redis timeout handling.
 */
export async function enqueueReviewJob(
  handle: Pick<ReviewQueueHandle, 'queue' | 'config'> & { connection?: Redis },
  rawPayload: unknown
): Promise<EnqueueReviewOutcome> {
  const payload = validateReviewJobPayload(rawPayload);
  const jobId = buildReviewJobId(payload);
  const jobOpts = buildDefaultReviewJobOptions(handle.config, jobId);

  const perform = async (): Promise<EnqueueReviewOutcome> => {
    const existing = await handle.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'completed') {
        return { outcome: 'ignored_completed', jobId, existingState: 'completed' };
      }
      if (state === 'failed') {
        try {
          await existing.retry();
        } catch {
          await existing.remove().catch(() => {});
          await handle.queue.add(REVIEW_JOB_NAME, payload, jobOpts);
        }
        const supersededJobIds = await invalidateOlderPendingJobs(handle, payload, jobId);
        return {
          outcome: 'requeued',
          jobId,
          existingState: 'failed',
          ...(supersededJobIds.length > 0 ? { supersededJobIds } : {}),
        };
      }
      if (
        state === 'waiting' ||
        state === 'delayed' ||
        state === 'active' ||
        state === 'prioritized' ||
        state === 'waiting-children'
      ) {
        return { outcome: 'duplicate', jobId, existingState: state };
      }
    }

    await handle.queue.add(REVIEW_JOB_NAME, payload, jobOpts);
    const supersededJobIds = await invalidateOlderPendingJobs(handle, payload, jobId);
    return {
      outcome: 'enqueued',
      jobId,
      ...(supersededJobIds.length > 0 ? { supersededJobIds } : {}),
    };
  };

  try {
    return await runWithTimeout(perform(), handle.config.enqueueTimeoutMs);
  } catch (err) {
    if (err instanceof ReviewJobValidationError) {
      throw err;
    }
    throw toQueueUnavailableError(err, 'Redis queue unavailable during enqueue.');
  }
}
