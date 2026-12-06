import { Job, Queue, UnrecoverableError } from 'bullmq';
import Redis from 'ioredis';
import { buildInterruptedCheckOutput, buildSupersededCheckOutput } from './checks/checkOutputBuilder';
import { CheckRunPublisher } from './checks/checkRunPublisher';
import { WorkerConfig } from './config';
import { GitHubChecksClient, GitHubPullRequestClient, RemoteCheckRun } from './github';
import { ReviewJobPayload } from './queue/reviewQueue';
import { RedisCheckRunStateStore } from './redis/publishState';
import { sanitizeSingleLine } from './sanitizer';
import { WorkerJobProgress, WorkerLogger } from './workerPipeline';

export const RECONCILER_SCHEDULER_ID = 'codesage-orphan-reconciler' as const;
export const RECONCILER_JOB_NAME = 'reconcile-orphan-check-runs' as const;

export interface ReconcilerRunSummary {
  scanned: number;
  reconciledCompleted: number;
  reconciledSuperseded: number;
  reconciledInterrupted: number;
  skippedActiveOrFresh: number;
}

async function getRedisNowMs(redis: Redis): Promise<number> {
  try {
    const t = await redis.time();
    const sec = Number(t[0]);
    const usec = Number(t[1]);
    if (Number.isFinite(sec) && Number.isFinite(usec)) {
      return sec * 1000 + Math.floor(usec / 1000);
    }
  } catch {
    // Fall back safely
  }
  return Date.now();
}

export async function registerReconcilerScheduler(
  queue: Queue<ReviewJobPayload>,
  config: Pick<WorkerConfig, 'reconcilerIntervalMs'>
): Promise<void> {
  await queue.upsertJobScheduler(
    RECONCILER_SCHEDULER_ID,
    { every: config.reconcilerIntervalMs },
    {
      name: RECONCILER_JOB_NAME,
      data: { schemaVersion: 1, kind: RECONCILER_JOB_NAME } as unknown as ReviewJobPayload,
      opts: {
        attempts: 1,
        removeOnComplete: { age: 3600, count: 50 },
        removeOnFail: { age: 86400, count: 50 },
      },
    }
  );
}

async function fetchRemoteCheckRunState(params: {
  checksClient: GitHubChecksClient;
  appId: string;
  installationId: number;
  owner: string;
  repo: string;
  checkRunId: number;
  headSha: string;
  checkRunName: string;
  timeoutMs: number;
}): Promise<RemoteCheckRun | undefined> {
  if (params.checksClient.getCheckRun) {
    return params.checksClient.getCheckRun({
      installationId: params.installationId,
      owner: params.owner,
      repo: params.repo,
      checkRunId: params.checkRunId,
      timeoutMs: params.timeoutMs,
    });
  }
  const runs = await params.checksClient.listCheckRunsForRef({
    installationId: params.installationId,
    owner: params.owner,
    repo: params.repo,
    ref: params.headSha,
    timeoutMs: params.timeoutMs,
  });
  return runs.find(
    (r) =>
      r.id === params.checkRunId &&
      r.appId !== null &&
      String(r.appId) === String(params.appId) &&
      r.name === params.checkRunName
  );
}

/**
 * Reconciles Check Runs still tracked as in_progress in Redis past `reconcilerStaleAgeMs`
 * whose BullMQ job is no longer active, completing orphaned runs truthfully against GitHub state.
 */
export async function runOrphanCheckRunReconciler(params: {
  redis: Redis;
  queue: Pick<Queue<ReviewJobPayload>, 'getJob'>;
  stateStore: RedisCheckRunStateStore;
  checksClient: GitHubChecksClient;
  prClient: GitHubPullRequestClient;
  publisher: CheckRunPublisher;
  config: Pick<WorkerConfig, 'githubAppId' | 'checkRunName' | 'checkRunRequestTimeoutMs' | 'reconcilerStaleAgeMs'>;
  logger?: WorkerLogger;
}): Promise<ReconcilerRunSummary> {
  const logger = params.logger ?? console;
  const nowMs = await getRedisNowMs(params.redis);
  const openEntries = await params.stateStore.listOpen();

  const summary: ReconcilerRunSummary = {
    scanned: openEntries.length,
    reconciledCompleted: 0,
    reconciledSuperseded: 0,
    reconciledInterrupted: 0,
    skippedActiveOrFresh: 0,
  };

  for (const entry of openEntries) {
    const createdAtMs = entry.createdAtMs ?? 0;
    if (nowMs - createdAtMs < params.config.reconcilerStaleAgeMs) {
      summary.skippedActiveOrFresh++;
      continue;
    }

    if (entry.jobId) {
      const job = await params.queue.getJob(entry.jobId).catch(() => undefined);
      if (job) {
        const state = await job.getState().catch(() => 'unknown');
        if (state === 'active') {
          summary.skippedActiveOrFresh++;
          continue;
        }
      }
    }

    try {
      const remoteRun = await fetchRemoteCheckRunState({
        checksClient: params.checksClient,
        appId: params.config.githubAppId,
        installationId: entry.installationId,
        owner: entry.owner,
        repo: entry.repo,
        checkRunId: entry.checkRunId,
        headSha: entry.headSha,
        checkRunName: entry.checkRunName ?? params.config.checkRunName,
        timeoutMs: params.config.checkRunRequestTimeoutMs,
      });

      if (!remoteRun || remoteRun.appId === null || String(remoteRun.appId) !== String(params.config.githubAppId)) {
        await params.stateStore.unregister(entry.checkRunId);
        summary.reconciledCompleted++;
        continue;
      }

      if (remoteRun.status === 'completed') {
        await params.stateStore.claimCompletion(entry.checkRunId);
        await params.stateStore.unregister(entry.checkRunId);
        summary.reconciledCompleted++;
        continue;
      }

      let newerHeadSha: string | undefined;
      if (params.prClient.getPullRequestHead && entry.pullNumber) {
        try {
          const head = await params.prClient.getPullRequestHead({
            installationId: entry.installationId,
            owner: entry.owner,
            repo: entry.repo,
            pullNumber: entry.pullNumber,
          });
          if (head.headSha !== entry.headSha) {
            newerHeadSha = head.headSha;
          }
        } catch {
          // Proceed with interrupted notice
        }
      }

      const output = newerHeadSha
        ? buildSupersededCheckOutput({ oldSha: entry.headSha, newerSha: newerHeadSha })
        : buildInterruptedCheckOutput(
            'CodeSage review worker did not complete before staleness reconciliation window.'
          );

      const outcome = await params.publisher.completeCheckRun({
        installationId: entry.installationId,
        owner: entry.owner,
        repo: entry.repo,
        checkRunId: entry.checkRunId,
        deliveryId: entry.deliveryId,
        output,
      });

      if (outcome.status === 'published' || outcome.status === 'partial') {
        if (newerHeadSha) {
          summary.reconciledSuperseded++;
        } else {
          summary.reconciledInterrupted++;
        }
        logger.log(
          `RECONCILED_ORPHAN_CHECK_RUN checkRunId=${entry.checkRunId} jobId=${sanitizeSingleLine(entry.jobId ?? 'unknown', 80)} conclusion=${output.conclusion}`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        `RECONCILER_ERROR checkRunId=${entry.checkRunId} error="${sanitizeSingleLine(msg, 200)}"`
      );
    }
  }

  return summary;
}

/**
 * Ensures permanently stalled or retry-exhausted BullMQ jobs never leave a GitHub Check Run
 * stuck in_progress when the failure happens outside the job processor (e.g. BullMQ stall limit).
 */
export async function finalizeFailedOrStalledJobCheckRun(params: {
  job: Pick<Job<ReviewJobPayload>, 'id' | 'name' | 'data' | 'attemptsMade' | 'opts' | 'progress'>;
  err: Error;
  stateStore: RedisCheckRunStateStore;
  publisher: CheckRunPublisher;
  config: Pick<WorkerConfig, 'jobAttempts'>;
  logger?: WorkerLogger;
}): Promise<boolean> {
  if (params.job.name === RECONCILER_JOB_NAME) {
    return false;
  }

  const maxAttempts = params.job.opts?.attempts ?? params.config.jobAttempts;
  const isStalledLimit = /stalled/i.test(params.err.message);
  const isUnrecoverable = params.err instanceof UnrecoverableError || params.err.name === 'UnrecoverableError';
  const isExhausted = params.job.attemptsMade >= maxAttempts;

  if (!isStalledLimit && !isUnrecoverable && !isExhausted) {
    return false;
  }

  const data = params.job.data as Partial<ReviewJobPayload> | undefined;
  const progress =
    typeof params.job.progress === 'object' && params.job.progress !== null
      ? (params.job.progress as Partial<WorkerJobProgress>)
      : {};

  let checkRunId =
    typeof progress.checkRunId === 'number' && progress.checkRunId > 0
      ? progress.checkRunId
      : undefined;

  if (!checkRunId && data?.installationId && data?.repositoryId && data?.pullRequestNumber && data?.headSha) {
    checkRunId = await params.stateStore
      .getCheckRunIdForReview({
        installationId: data.installationId,
        repositoryId: data.repositoryId,
        pullNumber: data.pullRequestNumber,
        headSha: data.headSha,
      })
      .catch(() => undefined);
  }

  if (!checkRunId || !data?.installationId || !data?.repositoryOwner || !data?.repositoryName) {
    return false;
  }

  if (await params.stateStore.isCompleted(checkRunId).catch(() => false)) {
    return false;
  }

  const reason = isStalledLimit
    ? 'Review worker stalled beyond allowable retry limit and could not complete.'
    : `Review could not be completed after permanent or final failure (${sanitizeSingleLine(params.err.message, 150)}).`;

  const outcome = await params.publisher
    .completeCheckRun({
      installationId: data.installationId,
      owner: data.repositoryOwner,
      repo: data.repositoryName,
      checkRunId,
      deliveryId: data.deliveryId ?? 'unknown',
      output: buildInterruptedCheckOutput(reason),
    })
    .catch(() => ({ status: 'failed' as const }));

  if (outcome.status === 'published' || outcome.status === 'partial') {
    params.logger?.log(
      `FINALIZED_FAILED_JOB_CHECK_RUN jobId=${sanitizeSingleLine(params.job.id ?? 'unknown', 80)} checkRunId=${checkRunId} stalled=${isStalledLimit}`
    );
    return true;
  }
  return false;
}
