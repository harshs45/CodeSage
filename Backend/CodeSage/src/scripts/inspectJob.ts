import 'dotenv/config';
import { Job, Queue } from 'bullmq';
import { loadRedisQueueConfig } from '../config';
import { createReviewQueue, ReviewJobPayload } from '../queue/reviewQueue';
import { RedisCheckRunStateStore } from '../redis/publishState';
import { sanitizeSingleLine } from '../sanitizer';
import { WorkerJobProgress } from '../workerPipeline';

export interface InspectedJobReport {
  found: boolean;
  query: string;
  jobId?: string;
  deliveryId?: string;
  repository?: string;
  pullRequestNumber?: number;
  headSha?: string;
  state?: string;
  attemptsMade?: number;
  maxAttempts?: number;
  timestamp?: number;
  processedOn?: number;
  finishedOn?: number;
  failureClass?: 'PERMANENT' | 'RATE_LIMITED' | 'TRANSIENT' | 'NONE';
  storedCheckRunId?: number;
  progressStage?: string;
}

function classifyFailureSummary(
  state: string,
  failedReason: string | undefined
): 'PERMANENT' | 'RATE_LIMITED' | 'TRANSIENT' | 'NONE' {
  if (!failedReason && state !== 'failed') {
    return 'NONE';
  }
  const msg = failedReason ?? '';
  if (/RATE_LIMITED|GITHUB_RATE_LIMIT|rate limit|429/i.test(msg)) {
    return 'RATE_LIMITED';
  }
  if (/UnrecoverableError|GITHUB_FORBIDDEN|GITHUB_UNAUTHORIZED|GITHUB_NOT_FOUND|MODEL_NOT_FOUND|UNAUTHORIZED|schemaVersion/i.test(msg)) {
    return 'PERMANENT';
  }
  return 'TRANSIENT';
}

async function findJobByDeliveryOrId(
  queue: Queue<ReviewJobPayload>,
  query: string
): Promise<Job<ReviewJobPayload> | undefined> {
  const trimmed = query.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith('r_')) {
    const direct = await queue.getJob(trimmed);
    if (direct) {
      return direct;
    }
  }

  const jobs = await queue.getJobs(
    ['active', 'waiting', 'delayed', 'prioritized', 'completed', 'failed'],
    0,
    199
  );
  return jobs.find((j) => j.id === trimmed || j.data?.deliveryId === trimmed);
}

/**
 * Inspects sanitized queue metadata for a given deliveryId or jobId without exposing code or secrets.
 */
export async function inspectReviewJob(params: {
  queue: Queue<ReviewJobPayload>;
  stateStore?: RedisCheckRunStateStore;
  query: string;
}): Promise<InspectedJobReport> {
  const job = await findJobByDeliveryOrId(params.queue, params.query);
  if (!job) {
    return {
      found: false,
      query: sanitizeSingleLine(params.query, 80),
    };
  }

  const state = await job.getState();
  const data = job.data as Partial<ReviewJobPayload> | undefined;
  const progress =
    typeof job.progress === 'object' && job.progress !== null
      ? (job.progress as Partial<WorkerJobProgress>)
      : {};

  let storedCheckRunId =
    typeof progress.checkRunId === 'number' && progress.checkRunId > 0
      ? progress.checkRunId
      : undefined;

  if (
    storedCheckRunId === undefined &&
    params.stateStore &&
    data?.installationId &&
    data?.repositoryId &&
    data?.pullRequestNumber &&
    data?.headSha
  ) {
    storedCheckRunId = await params.stateStore
      .getCheckRunIdForReview({
        installationId: data.installationId,
        repositoryId: data.repositoryId,
        pullNumber: data.pullRequestNumber,
        headSha: data.headSha,
      })
      .catch(() => undefined);
  }

  const repository =
    data?.repositoryOwner && data?.repositoryName
      ? `${sanitizeSingleLine(data.repositoryOwner, 80)}/${sanitizeSingleLine(data.repositoryName, 80)}`
      : undefined;

  return {
    found: true,
    query: sanitizeSingleLine(params.query, 80),
    jobId: job.id,
    deliveryId: data?.deliveryId ? sanitizeSingleLine(data.deliveryId, 80) : undefined,
    repository,
    pullRequestNumber: data?.pullRequestNumber,
    headSha: data?.headSha ? sanitizeSingleLine(data.headSha.slice(0, 12), 16) : undefined,
    state,
    attemptsMade: job.attemptsMade,
    maxAttempts: job.opts?.attempts,
    timestamp: job.timestamp,
    processedOn: job.processedOn,
    finishedOn: job.finishedOn,
    failureClass: classifyFailureSummary(state, job.failedReason),
    storedCheckRunId,
    progressStage: progress.stage ? sanitizeSingleLine(progress.stage, 40) : undefined,
  };
}

async function main(): Promise<void> {
  const query = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (!query) {
    console.error('Usage: npm run inspect:job -- <deliveryId|jobId>');
    process.exitCode = 1;
    return;
  }

  const config = loadRedisQueueConfig(process.env, { requireRedisUrl: true });
  const handle = createReviewQueue(config);
  const stateStore = new RedisCheckRunStateStore(handle.connection, config);
  try {
    const report = await inspectReviewJob({
      queue: handle.queue,
      stateStore,
      query,
    });
    console.log(JSON.stringify(report, null, 2));
    if (!report.found) {
      process.exitCode = 1;
    }
  } finally {
    await handle.close();
  }
}

if (require.main === module) {
  void main();
}
