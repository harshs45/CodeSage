import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import Redis from 'ioredis';
import {
  buildCheckOutput,
  buildInterruptedCheckOutput,
  buildSupersededCheckOutput,
} from './checks/checkOutputBuilder';
import { CheckRunPublisher } from './checks/checkRunPublisher';
import { WorkerConfig } from './config';
import { ReviewPersistenceStore } from './db/reviewRepository';
import {
  GitHubChecksClient,
  GitHubPullRequestClient,
} from './github';
import { formatReviewLogBlock } from './logging/reviewLogger';
import { RedisQueueConfig } from './config';
import { ReviewJobPayload, validateReviewJobPayload } from './queue/reviewQueue';
import { clearPendingPrJob } from './queue/supersedeRegistry';
import { RedisPublishLockManager } from './redis/publishState';
import {
  DistributedTokenBudget,
  GroqCompletionClient,
} from './reviewer/baseReviewer';
import { ModelConcurrencyLimiter } from './reviewer/concurrencyLimiter';
import { PreloadedAgentResult, runPullRequestReview } from './reviewer/reviewAgent';
import { sanitizeSingleLine } from './sanitizer';
import { AgentId, CheckRunConclusion, ReviewCoverage, ReviewErrorCode, ReviewResult } from './types';

export interface WorkerJobProgress {
  stage: string;
  deliveryId?: string;
  headSha?: string;
  checkRunId?: number;
  rateLimitRetries?: number;
}

export type WorkerErrorClass = 'PERMANENT' | 'RATE_LIMITED' | 'TRANSIENT';

export class RetryableWorkerError extends Error {
  readonly category: 'RATE_LIMITED' | 'TRANSIENT';
  readonly errorCode: ReviewErrorCode;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: {
      category: 'RATE_LIMITED' | 'TRANSIENT';
      errorCode: ReviewErrorCode;
      retryAfterMs?: number;
    }
  ) {
    super(message);
    this.name = 'RetryableWorkerError';
    this.category = options.category;
    this.errorCode = options.errorCode;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export interface WorkerLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

export interface WorkerJobDependencies {
  config: WorkerConfig;
  prClient: GitHubPullRequestClient;
  checksClient: GitHubChecksClient;
  publisher: CheckRunPublisher;
  groqClient: GroqCompletionClient;
  modelLimiter?: ModelConcurrencyLimiter;
  accountBudget?: DistributedTokenBudget;
  publishLock?: RedisPublishLockManager;
  reviewStore?: ReviewPersistenceStore;
  redis?: Redis;
  queueConfig?: Pick<RedisQueueConfig, 'queuePrefix' | 'queueName'>;
  shutdownSignal?: AbortSignal;
  logger?: WorkerLogger;
  nowFn?: () => number;
}

export interface WorkerReviewJobResult {
  status: 'completed' | 'already_reviewed' | 'superseded' | 'closed_pr' | 'expired';
  jobId: string;
  deliveryId: string;
  headSha: string;
  latestHeadSha?: string;
  checkRunId?: number;
  conclusion?: CheckRunConclusion;
  coverageStatus?: ReviewCoverage['status'];
  findingsCount?: number;
  postedAnnotations?: number;
}

export function classifyWorkerErrorCode(
  errorCode: ReviewErrorCode,
  httpStatus?: number
): WorkerErrorClass {
  if (
    errorCode === 'GITHUB_UNAUTHORIZED' ||
    errorCode === 'GITHUB_FORBIDDEN' ||
    errorCode === 'GITHUB_NOT_FOUND' ||
    errorCode === 'UNAUTHORIZED' ||
    errorCode === 'MODEL_NOT_FOUND' ||
    errorCode === 'CONFIG_ERROR'
  ) {
    return 'PERMANENT';
  }

  if (
    httpStatus !== undefined &&
    httpStatus >= 400 &&
    httpStatus < 500 &&
    httpStatus !== 429 &&
    httpStatus !== 408
  ) {
    return 'PERMANENT';
  }

  if (errorCode === 'RATE_LIMITED' || errorCode === 'GITHUB_RATE_LIMIT') {
    return 'RATE_LIMITED';
  }

  return 'TRANSIENT';
}

function buildCorrelationPrefix(params: {
  deliveryId: string;
  jobId: string;
  checkRunId?: number;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
}): string {
  return (
    `deliveryId=${sanitizeSingleLine(params.deliveryId, 80)} ` +
    `jobId=${sanitizeSingleLine(params.jobId, 80)} ` +
    `checkRunId=${params.checkRunId ?? 'none'} ` +
    `repo=${sanitizeSingleLine(params.owner, 80)}/${sanitizeSingleLine(params.repo, 80)} ` +
    `pr=#${params.pullNumber} ` +
    `sha=${sanitizeSingleLine(params.headSha.slice(0, 12), 16)}`
  );
}

async function safeUpdateProgress(
  job: Pick<Job<ReviewJobPayload, WorkerReviewJobResult>, 'updateProgress'>,
  progress: WorkerJobProgress
): Promise<void> {
  try {
    await job.updateProgress(progress);
  } catch {
    // Non-fatal; Redis check-run registry (Item 5) provides durable fallback across crashes.
  }
}

function readProgressObject(progress: unknown): Partial<WorkerJobProgress> {
  if (typeof progress === 'object' && progress !== null) {
    return progress as Partial<WorkerJobProgress>;
  }
  return {};
}

async function getRedisServerNowMs(redis: Redis | undefined, fallbackNow: () => number): Promise<number> {
  if (!redis) {
    return fallbackNow();
  }
  try {
    const timeParts = await redis.time();
    const sec = Number(timeParts[0]);
    const usec = Number(timeParts[1]);
    if (Number.isFinite(sec) && Number.isFinite(usec)) {
      return sec * 1000 + Math.floor(usec / 1000);
    }
  } catch {
    // Fall back safely if Redis TIME probe fails transiently
  }
  return fallbackNow();
}

async function clearPendingIfConfigured(
  deps: WorkerJobDependencies,
  payload: ReviewJobPayload,
  jobId: string
): Promise<void> {
  if (!deps.redis) {
    return;
  }
  await clearPendingPrJob(
    deps.redis,
    deps.queueConfig ?? deps.config.redis,
    {
      installationId: payload.installationId,
      repositoryId: payload.repositoryId,
      pullRequestNumber: payload.pullRequestNumber,
    },
    jobId
  ).catch(() => {});
}

async function completeOpenCheckRunSafely(params: {
  deps: WorkerJobDependencies;
  checkRunId: number | undefined;
  owner: string;
  repo: string;
  payload: ReviewJobPayload;
  output: ReturnType<typeof buildInterruptedCheckOutput>;
}): Promise<void> {
  if (!params.deps.config.checkRunEnabled || params.checkRunId === undefined) {
    return;
  }
  await params.deps.publisher
    .completeCheckRun({
      installationId: params.payload.installationId,
      owner: params.owner,
      repo: params.repo,
      checkRunId: params.checkRunId,
      deliveryId: params.payload.deliveryId,
      output: params.output,
    })
    .catch(() => {});
}

async function completeInProgressShaAsSuperseded(params: {
  deps: WorkerJobDependencies;
  owner: string;
  repo: string;
  payload: ReviewJobPayload;
  knownCheckRunId?: number;
  newerSha: string;
}): Promise<number | undefined> {
  if (!params.deps.config.checkRunEnabled) {
    return undefined;
  }

  let targetCheckRunId = params.knownCheckRunId;
  if (targetCheckRunId === undefined) {
    try {
      const existing = await params.deps.checksClient.listCheckRunsForRef({
        installationId: params.payload.installationId,
        owner: params.owner,
        repo: params.repo,
        ref: params.payload.headSha,
        timeoutMs: params.deps.config.checkRunRequestTimeoutMs,
      });
      const openRun = existing.find(
        (run) =>
          run.appId !== null &&
          String(run.appId) === String(params.deps.config.githubAppId) &&
          run.name === params.deps.config.checkRunName &&
          (run.status === 'in_progress' || run.status === 'queued')
      );
      targetCheckRunId = openRun?.id;
    } catch {
      return undefined;
    }
  }

  if (targetCheckRunId === undefined) {
    return undefined;
  }

  const out = buildSupersededCheckOutput({
    oldSha: params.payload.headSha,
    newerSha: params.newerSha,
  });
  await completeOpenCheckRunSafely({
    deps: params.deps,
    checkRunId: targetCheckRunId,
    owner: params.owner,
    repo: params.repo,
    payload: params.payload,
    output: out,
  });
  return targetCheckRunId;
}

/**
 * Executes a single queued PR review job cleanly using Phase 1-3 review modules,
 * Redis distributed coordination, freshness & head-SHA checks, Check Run updates,
 * and BullMQ retry/permanent error taxonomy.
 */
export async function executeWorkerReviewJob(
  job: Pick<
    Job<ReviewJobPayload, WorkerReviewJobResult>,
    'id' | 'data' | 'timestamp' | 'attemptsMade' | 'opts' | 'progress' | 'updateProgress' | 'moveToDelayed'
  >,
  token: string | undefined,
  deps: WorkerJobDependencies
): Promise<WorkerReviewJobResult> {
  const logger = deps.logger ?? console;
  const nowFn = deps.nowFn ?? (() => Date.now());
  const jobId = job.id ?? 'unknown';

  // 1. Strict schema & payload validation -> permanent failure immediately on mismatch
  let payload: ReviewJobPayload;
  try {
    payload = validateReviewJobPayload(job.data);
  } catch (err) {
    const msg = sanitizeSingleLine(
      err instanceof Error ? err.message : 'Invalid review job payload.',
      250
    );
    logger.error(`JOB_PERMANENT_INVALID jobId=${sanitizeSingleLine(jobId, 80)} reason="${msg}"`);
    throw new UnrecoverableError(msg);
  }

  const initialProgress = readProgressObject(job.progress);
  let activeOwner = payload.repositoryOwner;
  let activeRepo = payload.repositoryName;
  let activeReviewRunId: string | undefined;
  let activeCheckRunId =
    typeof initialProgress.checkRunId === 'number' && initialProgress.checkRunId > 0
      ? initialProgress.checkRunId
      : undefined;
  let rateLimitRetries =
    typeof initialProgress.rateLimitRetries === 'number' && initialProgress.rateLimitRetries >= 0
      ? initialProgress.rateLimitRetries
      : 0;

  const logTag = () =>
    buildCorrelationPrefix({
      deliveryId: payload.deliveryId,
      jobId,
      checkRunId: activeCheckRunId,
      owner: activeOwner,
      repo: activeRepo,
      pullNumber: payload.pullRequestNumber,
      headSha: payload.headSha,
    });

  // 2. Job freshness (24h max age using Redis server TIME when connected)
  const currentNowMs = await getRedisServerNowMs(deps.redis, nowFn);
  const enqueuedAtMs =
    typeof job.timestamp === 'number' && job.timestamp > 0 ? job.timestamp : currentNowMs;
  const ageMs = Math.max(0, currentNowMs - enqueuedAtMs);
  if (ageMs > deps.config.jobMaxAgeMs) {
    logger.log(
      `STAGE_EXPIRED ${logTag()} ageMs=${ageMs} maxAgeMs=${deps.config.jobMaxAgeMs}`
    );
    await clearPendingIfConfigured(deps, payload, jobId);
    return {
      status: 'expired',
      jobId,
      deliveryId: payload.deliveryId,
      headSha: payload.headSha,
    };
  }

  const maxAttempts =
    typeof job.opts?.attempts === 'number' && job.opts.attempts > 0
      ? job.opts.attempts
      : deps.config.jobAttempts;
  const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

  // Enforce per-review deadline + external shutdown signal
  const reviewStartedAt = nowFn();
  const reviewController = new AbortController();
  const onExternalAbort = () => reviewController.abort();
  if (deps.shutdownSignal?.aborted) {
    reviewController.abort();
  } else {
    deps.shutdownSignal?.addEventListener('abort', onExternalAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => reviewController.abort(), deps.config.reviewDeadlineMs);
  deadlineTimer.unref();

  const handleFailureWithTaxonomy = async (params: {
    errorCode: ReviewErrorCode;
    safeMessage: string;
    httpStatus?: number;
    retryAfterMs?: number;
    reviewResult?: ReviewResult;
  }): Promise<never> => {
    const errorClass = classifyWorkerErrorCode(params.errorCode, params.httpStatus);

    if (errorClass === 'PERMANENT') {
      logger.error(
        `STAGE_FAILED_PERMANENT ${logTag()} errorCode=${params.errorCode} reason="${sanitizeSingleLine(params.safeMessage, 200)}"`
      );
      const failResult: ReviewResult =
        params.reviewResult ?? {
          status: 'failed',
          errorCode: params.errorCode,
          safeMessage: params.safeMessage,
        };
      await completeOpenCheckRunSafely({
        deps,
        checkRunId: activeCheckRunId,
        owner: activeOwner,
        repo: activeRepo,
        payload,
        output: buildCheckOutput(failResult, {
          headSha: payload.headSha,
          model: deps.config.groqModel,
          durationMs: Math.max(0, nowFn() - reviewStartedAt),
        }),
      });
      await clearPendingIfConfigured(deps, payload, jobId);
      if (deps.reviewStore && activeReviewRunId) {
        await deps.reviewStore
          .markReviewRunTerminal({
            installationId: payload.installationId,
            reviewRunId: activeReviewRunId,
            status: 'failed',
            conclusion: 'failure',
            checkRunId: activeCheckRunId,
            errorCode: params.errorCode,
            safeErrorMessage: params.safeMessage,
          })
          .catch(() => {});
      }
      throw new UnrecoverableError(
        sanitizeSingleLine(`[${params.errorCode}] ${params.safeMessage}`, 250)
      );
    }

    if (errorClass === 'RATE_LIMITED') {
      const nextRateAttempt = rateLimitRetries + 1;
      if (nextRateAttempt <= maxAttempts && !reviewController.signal.aborted) {
        const delayMs = Math.min(
          deps.config.jobBackoffMaxMs,
          Math.max(
            1000,
            params.retryAfterMs ?? deps.config.jobBackoffBaseMs * Math.pow(2, rateLimitRetries)
          )
        );
        await safeUpdateProgress(job, {
          stage: 'rate_limit_delayed',
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
          rateLimitRetries: nextRateAttempt,
        });
        logger.log(
          `STAGE_RATE_LIMIT_DELAYED ${logTag()} errorCode=${params.errorCode} delayMs=${delayMs} attempt=${nextRateAttempt}/${maxAttempts}`
        );
        if (typeof job.moveToDelayed === 'function' && token) {
          await job.moveToDelayed(Date.now() + delayMs, token);
          throw new DelayedError(
            sanitizeSingleLine(`Rate limited (${params.errorCode}); delayed ${delayMs}ms`, 200)
          );
        }
        throw new RetryableWorkerError(params.safeMessage, {
          category: 'RATE_LIMITED',
          errorCode: params.errorCode,
          retryAfterMs: delayMs,
        });
      }
    }

    if (isFinalAttempt || rateLimitRetries >= maxAttempts) {
      logger.error(
        `STAGE_FAILED_FINAL ${logTag()} errorCode=${params.errorCode} attempts=${job.attemptsMade + 1}/${maxAttempts} reason="${sanitizeSingleLine(params.safeMessage, 200)}"`
      );
      const failResult: ReviewResult =
        params.reviewResult ?? {
          status: 'failed',
          errorCode: params.errorCode,
          safeMessage: params.safeMessage,
        };
      await completeOpenCheckRunSafely({
        deps,
        checkRunId: activeCheckRunId,
        owner: activeOwner,
        repo: activeRepo,
        payload,
        output: buildCheckOutput(failResult, {
          headSha: payload.headSha,
          model: deps.config.groqModel,
          durationMs: Math.max(0, nowFn() - reviewStartedAt),
        }),
      });
      await clearPendingIfConfigured(deps, payload, jobId);
      if (deps.reviewStore && activeReviewRunId) {
        await deps.reviewStore
          .markReviewRunTerminal({
            installationId: payload.installationId,
            reviewRunId: activeReviewRunId,
            status: 'failed',
            conclusion: 'failure',
            checkRunId: activeCheckRunId,
            errorCode: params.errorCode,
            safeErrorMessage: params.safeMessage,
          })
          .catch(() => {});
      }
    } else {
      logger.log(
        `STAGE_RETRY_SCHEDULED ${logTag()} errorCode=${params.errorCode} attempt=${job.attemptsMade + 1}/${maxAttempts}`
      );
    }

    throw new RetryableWorkerError(params.safeMessage, {
      category: errorClass === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'TRANSIENT',
      errorCode: params.errorCode,
      retryAfterMs: params.retryAfterMs,
    });
  };

  try {
    logger.log(`STAGE_START ${logTag()} attempt=${job.attemptsMade + 1}/${maxAttempts}`);

    // 3. Resolve repository by numeric repositoryId + fetch PR metadata/files from GitHub
    const fetched = await deps.prClient.fetchPullRequestData({
      installationId: payload.installationId,
      owner: payload.repositoryOwner,
      repo: payload.repositoryName,
      repositoryId: payload.repositoryId,
      pullNumber: payload.pullRequestNumber,
      expectedHeadSha: payload.headSha,
      signal: reviewController.signal,
    });

    if (fetched.status === 'aborted') {
      const reason = deps.shutdownSignal?.aborted
        ? 'Worker shutdown interrupted the review before GitHub fetch completed.'
        : 'Overall PR review deadline exceeded during GitHub fetch.';
      if (deps.shutdownSignal?.aborted) {
        await completeOpenCheckRunSafely({
          deps,
          checkRunId: activeCheckRunId,
          owner: activeOwner,
          repo: activeRepo,
          payload,
          output: buildInterruptedCheckOutput(reason),
        });
        throw new RetryableWorkerError(reason, { category: 'TRANSIENT', errorCode: 'TIMEOUT' });
      }
      return await handleFailureWithTaxonomy({
        errorCode: 'TIMEOUT',
        safeMessage: reason,
      });
    }

    if (fetched.status === 'failed') {
      return await handleFailureWithTaxonomy({
        errorCode: fetched.errorCode,
        safeMessage: fetched.safeMessage,
        httpStatus: fetched.httpStatus,
        retryAfterMs: fetched.retryAfterMs,
      });
    }

    activeOwner = fetched.resolvedOwner ?? activeOwner;
    activeRepo = fetched.resolvedRepo ?? activeRepo;

    if (fetched.status === 'closed_pr') {
      logger.log(
        `STAGE_CLOSED_PR ${logTag()} merged=${fetched.merged}`
      );
      await completeOpenCheckRunSafely({
        deps,
        checkRunId: activeCheckRunId,
        owner: activeOwner,
        repo: activeRepo,
        payload,
        output: buildInterruptedCheckOutput(
          `Pull request #${payload.pullRequestNumber} is already closed${fetched.merged ? ' (merged)' : ''}.`
        ),
      });
      await clearPendingIfConfigured(deps, payload, jobId);
      return {
        status: 'closed_pr',
        jobId,
        deliveryId: payload.deliveryId,
        headSha: payload.headSha,
        ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
      };
    }

    if (fetched.status === 'superseded') {
      logger.log(
        `STAGE_SUPERSEDED_BEFORE_WORK ${logTag()} latestHeadSha=${sanitizeSingleLine(fetched.latestHeadSha.slice(0, 12), 16)}`
      );
      const closedRunId = await completeInProgressShaAsSuperseded({
        deps,
        owner: activeOwner,
        repo: activeRepo,
        payload,
        knownCheckRunId: activeCheckRunId,
        newerSha: fetched.latestHeadSha,
      });
      await clearPendingIfConfigured(deps, payload, jobId);
      return {
        status: 'superseded',
        jobId,
        deliveryId: payload.deliveryId,
        headSha: payload.headSha,
        latestHeadSha: fetched.latestHeadSha,
        ...(closedRunId !== undefined ? { checkRunId: closedRunId } : {}),
      };
    }

    // 4. Create or reuse in_progress Check Run and persist ID in job progress immediately
    let reusedExistingCheckRun = false;
    if (deps.config.checkRunEnabled) {
      const started = await deps.publisher.prepareAndStartCheckRun({
        installationId: payload.installationId,
        owner: activeOwner,
        repo: activeRepo,
        repoId: fetched.repoId ?? payload.repositoryId,
        pullNumber: payload.pullRequestNumber,
        headSha: payload.headSha,
        deliveryId: payload.deliveryId,
        isFork: Boolean(fetched.headRepoIsNull),
        jobId,
        preferredCheckRunId: activeCheckRunId,
        reuseExistingInProgress: true,
        publishLock: deps.publishLock,
        signal: reviewController.signal,
      });

      if (started.status === 'already_reviewed') {
        activeCheckRunId = started.checkRunId;
        logger.log(`STAGE_ALREADY_REVIEWED ${logTag()}`);
        await safeUpdateProgress(job, {
          stage: 'already_reviewed',
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          checkRunId: started.checkRunId,
          rateLimitRetries,
        });
        await clearPendingIfConfigured(deps, payload, jobId);
        return {
          status: 'already_reviewed',
          jobId,
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          checkRunId: started.checkRunId,
        };
      }

      if (started.status === 'permission_denied' || started.status === 'rejected_fork' || started.status === 'rejected') {
        return await handleFailureWithTaxonomy({
          errorCode: started.status === 'permission_denied' ? 'GITHUB_FORBIDDEN' : 'GITHUB_API_ERROR',
          safeMessage: started.safeMessage,
          httpStatus: started.status === 'permission_denied' ? 403 : 422,
        });
      }

      if (started.status === 'aborted') {
        const reason = deps.shutdownSignal?.aborted
          ? 'Worker shutdown interrupted Check Run creation.'
          : 'Overall PR review deadline exceeded while creating Check Run.';
        throw new RetryableWorkerError(reason, { category: 'TRANSIENT', errorCode: 'TIMEOUT' });
      }

      if (started.status === 'failed') {
        return await handleFailureWithTaxonomy({
          errorCode: 'GITHUB_API_ERROR',
          safeMessage: started.safeMessage,
        });
      }

      reusedExistingCheckRun = Boolean(started.reused);
      activeCheckRunId = started.checkRunId;
      await safeUpdateProgress(job, {
        stage: 'in_progress',
        deliveryId: payload.deliveryId,
        headSha: payload.headSha,
        checkRunId: started.checkRunId,
        rateLimitRetries,
      });
      logger.log(
        `STAGE_CHECK_RUN_STARTED ${logTag()} reused=${reusedExistingCheckRun} filesChanged=${fetched.files.length}`
      );
    }

    // 4b. Initialize durable PostgreSQL review run and load any succeeded specialist results for retry reuse
    let preloadedAgentResults: Partial<Record<AgentId, PreloadedAgentResult>> | undefined;
    if (deps.reviewStore) {
      try {
        const startedRun = await deps.reviewStore.upsertReviewRunStart({
          installationId: payload.installationId,
          repositoryId: fetched.repoId ?? payload.repositoryId,
          repositoryOwner: activeOwner,
          repositoryName: activeRepo,
          pullRequestNumber: payload.pullRequestNumber,
          headSha: fetched.headSha,
          bullmqJobId: jobId,
          deliveryId: payload.deliveryId,
          correlationId: payload.correlationId,
          model: deps.config.groqModel,
        });
        activeReviewRunId = startedRun.reviewRunId;
        preloadedAgentResults = startedRun.succeededAgents;
        const reusedAgentsCount = Object.keys(preloadedAgentResults).length;
        if (reusedAgentsCount > 0) {
          logger.log(
            `STAGE_DB_RETRY_REUSE ${logTag()} reviewRunId=${activeReviewRunId} reusedAgents=${reusedAgentsCount}`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'PostgreSQL startup persistence failed.';
        return await handleFailureWithTaxonomy({
          errorCode: 'PROVIDER_ERROR',
          safeMessage: `PostgreSQL review initialization failed: ${sanitizeSingleLine(msg, 180)}`,
        });
      }
    }

    // 5. Execute Phase 1 selection & Phase 3 multi-agent orchestration + deterministic Phase 5 aggregation
    const remainingDeadlineMs = Math.max(
      1,
      deps.config.reviewDeadlineMs - Math.max(0, nowFn() - reviewStartedAt)
    );
    const reviewResult = await runPullRequestReview(
      {
        owner: activeOwner,
        repo: activeRepo,
        pull_number: payload.pullRequestNumber,
        headSha: fetched.headSha,
        title: fetched.title,
        files: fetched.files,
      },
      {
        headSha: fetched.headSha,
        hitFileListingCap: fetched.hitFileListingCap,
        signal: reviewController.signal,
        client: deps.groqClient,
        modelLimiter: deps.modelLimiter,
        accountBudget: deps.accountBudget,
        ...(preloadedAgentResults ? { preloadedAgentResults } : {}),
        config: {
          model: deps.config.groqModel,
          useJsonMode: deps.config.groqUseJsonMode,
          maxFilesPerReview: deps.config.maxFilesPerReview,
          maxCharsPerPatch: deps.config.maxCharsPerPatch,
          maxTotalCharsPerReview: deps.config.maxTotalCharsPerReview,
          maxUserPromptCharsPerRequest: deps.config.maxUserPromptCharsPerRequest,
          maxFilesPerRequest: deps.config.maxFilesPerRequest,
          maxRequestsPerReview: deps.config.maxRequestsPerReview,
          maxModelOutputTokens: deps.config.maxModelOutputTokens,
          maxConcurrentModelCalls: deps.config.maxConcurrentModelCalls,
          maxReviewTokenBudget: deps.config.maxReviewTokenBudget,
          maxReviewCostUsd: deps.config.maxReviewCostUsd,
          modelInputCostPer1MTokens: deps.config.modelInputCostPer1MTokens,
          modelOutputCostPer1MTokens: deps.config.modelOutputCostPer1MTokens,
          requestTimeoutMs: deps.config.groqRequestTimeoutMs,
          reviewDeadlineMs: remainingDeadlineMs,
          maxAttempts: 3,
          nowFn,
          logger: {
            log: (msg) => logger.log(`${logTag()} ${sanitizeSingleLine(msg, 300)}`),
            error: (msg) => logger.error(`${logTag()} ${sanitizeSingleLine(msg, 300)}`),
          },
        },
      }
    );

    if (reviewController.signal.aborted && reviewResult.status === 'failed') {
      // Check if PR head changed mid-run so superseded Check Run reflects the true reason
      let latestHeadSha: string | undefined;
      if (deps.prClient.getPullRequestHead) {
        try {
          const head = await deps.prClient.getPullRequestHead({
            installationId: payload.installationId,
            owner: activeOwner,
            repo: activeRepo,
            pullNumber: payload.pullRequestNumber,
          });
          latestHeadSha = head.headSha;
        } catch {
          // Non-fatal
        }
      }
      if (latestHeadSha && latestHeadSha !== payload.headSha) {
        logger.log(
          `STAGE_SUPERSEDED_MID_RUN ${logTag()} latestHeadSha=${sanitizeSingleLine(latestHeadSha.slice(0, 12), 16)}`
        );
        await completeInProgressShaAsSuperseded({
          deps,
          owner: activeOwner,
          repo: activeRepo,
          payload,
          knownCheckRunId: activeCheckRunId,
          newerSha: latestHeadSha,
        });
        await clearPendingIfConfigured(deps, payload, jobId);
        return {
          status: 'superseded',
          jobId,
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          latestHeadSha,
          ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
        };
      }

      const deadlineReason = deps.shutdownSignal?.aborted
        ? 'Worker shutdown interrupted review execution.'
        : 'Overall PR review deadline exceeded during specialist execution.';
      await completeOpenCheckRunSafely({
        deps,
        checkRunId: activeCheckRunId,
        owner: activeOwner,
        repo: activeRepo,
        payload,
        output: buildInterruptedCheckOutput(deadlineReason),
      });
      throw new RetryableWorkerError(deadlineReason, {
        category: 'TRANSIENT',
        errorCode: 'TIMEOUT',
      });
    }

    if (reviewResult.status === 'failed') {
      return await handleFailureWithTaxonomy({
        errorCode: reviewResult.errorCode,
        safeMessage: reviewResult.safeMessage,
        reviewResult,
      });
    }

    // 6. Authoritative GitHub head SHA & open-state re-check immediately before publishing
    if (deps.prClient.getPullRequestHead) {
      const liveHead = await deps.prClient.getPullRequestHead({
        installationId: payload.installationId,
        owner: activeOwner,
        repo: activeRepo,
        pullNumber: payload.pullRequestNumber,
        signal: reviewController.signal,
      });
      if (liveHead.state === 'closed' || liveHead.merged) {
        logger.log(`STAGE_CLOSED_BEFORE_PUBLISH ${logTag()}`);
        await completeOpenCheckRunSafely({
          deps,
          checkRunId: activeCheckRunId,
          owner: activeOwner,
          repo: activeRepo,
          payload,
          output: buildInterruptedCheckOutput(
            `Pull request #${payload.pullRequestNumber} closed before review publishing.`
          ),
        });
        await clearPendingIfConfigured(deps, payload, jobId);
        if (deps.reviewStore && activeReviewRunId) {
          await deps.reviewStore
            .markReviewRunTerminal({
              installationId: payload.installationId,
              reviewRunId: activeReviewRunId,
              status: 'closed_pr',
              conclusion: 'failure',
              checkRunId: activeCheckRunId,
            })
            .catch(() => {});
        }
        return {
          status: 'closed_pr',
          jobId,
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
        };
      }
      if (liveHead.headSha !== payload.headSha) {
        logger.log(
          `STAGE_SUPERSEDED_BEFORE_PUBLISH ${logTag()} latestHeadSha=${sanitizeSingleLine(liveHead.headSha.slice(0, 12), 16)}`
        );
        await completeInProgressShaAsSuperseded({
          deps,
          owner: activeOwner,
          repo: activeRepo,
          payload,
          knownCheckRunId: activeCheckRunId,
          newerSha: liveHead.headSha,
        });
        await clearPendingIfConfigured(deps, payload, jobId);
        if (deps.reviewStore && activeReviewRunId) {
          await deps.reviewStore
            .markReviewRunTerminal({
              installationId: payload.installationId,
              reviewRunId: activeReviewRunId,
              status: 'superseded',
              conclusion: 'cancelled',
              checkRunId: activeCheckRunId,
            })
            .catch(() => {});
        }
        return {
          status: 'superseded',
          jobId,
          deliveryId: payload.deliveryId,
          headSha: payload.headSha,
          latestHeadSha: liveHead.headSha,
          ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
        };
      }
    }

    const durationMs = Math.max(0, nowFn() - reviewStartedAt);
    logger.log(
      formatReviewLogBlock(reviewResult, {
        owner: activeOwner,
        repo: activeRepo,
        pullNumber: payload.pullRequestNumber,
        headSha: payload.headSha,
        deliveryId: payload.deliveryId,
        durationMs,
      })
    );

    // 6b. Persist consolidated findings & agent provenance to PostgreSQL BEFORE Check Run publishing
    const prebuiltOutput = buildCheckOutput(reviewResult, {
      headSha: payload.headSha,
      model: deps.config.groqModel,
      durationMs,
      maxAnnotations: deps.config.maxAnnotationsPerRun,
    });

    if (deps.reviewStore && activeReviewRunId) {
      try {
        await deps.reviewStore.persistReviewResultsBeforePublish({
          installationId: payload.installationId,
          reviewRunId: activeReviewRunId,
          reviewResult,
          summaryMarkdown: prebuiltOutput.summary,
        });
        logger.log(
          `STAGE_PERSISTED_BEFORE_PUBLISH ${logTag()} reviewRunId=${activeReviewRunId} findings=${reviewResult.findings.length + reviewResult.unanchored.length}`
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'PostgreSQL persistence failed.';
        return await handleFailureWithTaxonomy({
          errorCode: 'PROVIDER_ERROR',
          safeMessage: `PostgreSQL persistence failed before publishing: ${sanitizeSingleLine(msg, 180)}`,
        });
      }
    }

    // 7. Publish Check Run & annotations per Phase 2 rules
    let conclusion: CheckRunConclusion | undefined = prebuiltOutput.conclusion;
    let postedAnnotations = 0;

    if (deps.config.checkRunEnabled && activeCheckRunId !== undefined) {
      const output = prebuiltOutput;
      const publishOutcome = await deps.publisher.completeCheckRun({
        installationId: payload.installationId,
        owner: activeOwner,
        repo: activeRepo,
        checkRunId: activeCheckRunId,
        deliveryId: payload.deliveryId,
        output,
        reviewResult,
        outputContext: {
          headSha: payload.headSha,
          model: deps.config.groqModel,
          durationMs,
          maxAnnotations: deps.config.maxAnnotationsPerRun,
        },
        reconcileExistingAnnotations: reusedExistingCheckRun || job.attemptsMade > 0,
        maxAnnotations: deps.config.maxAnnotationsPerRun,
        publishLock: deps.publishLock,
        lockIdentity: {
          installationId: payload.installationId,
          repositoryId: fetched.repoId ?? payload.repositoryId,
          pullNumber: payload.pullRequestNumber,
          headSha: payload.headSha,
        },
        signal: reviewController.signal,
      });

      if (publishOutcome.status === 'failed') {
        return await handleFailureWithTaxonomy({
          errorCode: 'GITHUB_API_ERROR',
          safeMessage: publishOutcome.safeMessage ?? 'Check Run publishing failed.',
        });
      }
      conclusion = output.conclusion;
      postedAnnotations = publishOutcome.postedAnnotations;
    }

    if (deps.reviewStore && activeReviewRunId) {
      await deps.reviewStore
        .markReviewRunPublished({
          installationId: payload.installationId,
          reviewRunId: activeReviewRunId,
          checkRunId: activeCheckRunId,
          conclusion: conclusion ?? prebuiltOutput.conclusion,
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error(`Failed to mark review_run published: ${sanitizeSingleLine(msg, 160)}`);
        });
    }

    await safeUpdateProgress(job, {
      stage: 'completed',
      deliveryId: payload.deliveryId,
      headSha: payload.headSha,
      ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
      rateLimitRetries,
    });
    await clearPendingIfConfigured(deps, payload, jobId);

    logger.log(
      `STAGE_COMPLETED ${logTag()} coverage=${reviewResult.coverage.status} findings=${reviewResult.findings.length} annotations=${postedAnnotations} conclusion=${conclusion ?? 'none'}`
    );

    return {
      status: 'completed',
      jobId,
      deliveryId: payload.deliveryId,
      headSha: payload.headSha,
      ...(activeCheckRunId !== undefined ? { checkRunId: activeCheckRunId } : {}),
      ...(conclusion ? { conclusion } : {}),
      coverageStatus: reviewResult.coverage.status,
      findingsCount: reviewResult.findings.length,
      postedAnnotations,
    };
  } finally {
    clearTimeout(deadlineTimer);
    deps.shutdownSignal?.removeEventListener('abort', onExternalAbort);
  }
}
