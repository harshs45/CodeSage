import crypto from 'node:crypto';
import 'dotenv/config';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { CheckRunPublisher } from './checks/checkRunPublisher';
import { loadWorkerConfig, WorkerConfig } from './config';
import {
  createGitHubClients,
  GitHubChecksClient,
  GitHubPullRequestClient,
} from './github';
import {
  REVIEW_JOB_NAME,
  ReviewJobPayload,
} from './queue/reviewQueue';
import {
  finalizeFailedOrStalledJobCheckRun,
  RECONCILER_JOB_NAME,
  registerReconcilerScheduler,
  runOrphanCheckRunReconciler,
} from './reconciler';
import {
  closeRedisConnection,
  createRedisWorkerConnection,
  redactRedisUrl,
} from './redis/connection';
import { RedisGroqAccountBudget } from './redis/groqBudget';
import { clearWorkerHeartbeat, writeWorkerHeartbeat } from './redis/heartbeat';
import { RedisModelConcurrencyLimiter } from './redis/modelSemaphore';
import { RedisCheckRunStateStore, RedisPublishLockManager } from './redis/publishState';
import { createDefaultGroqClient, GroqCompletionClient } from './reviewer/baseReviewer';
import { sanitizeSingleLine } from './sanitizer';
import {
  executeWorkerReviewJob,
  WorkerJobDependencies,
  WorkerLogger,
  WorkerReviewJobResult,
} from './workerPipeline';

export function startWorkerEntrypoint(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return loadWorkerConfig(env);
}

export interface ReviewWorkerRuntime {
  config: WorkerConfig;
  worker: Worker<ReviewJobPayload, WorkerReviewJobResult>;
  queue: Queue<ReviewJobPayload>;
  workerConnection: Redis;
  commandConnection: Redis;
  modelLimiter: RedisModelConcurrencyLimiter;
  accountBudget: RedisGroqAccountBudget;
  close: () => Promise<void>;
}

export async function createReviewWorkerRuntime(options: {
  config: WorkerConfig;
  prClient?: GitHubPullRequestClient;
  checksClient?: GitHubChecksClient;
  groqClient?: GroqCompletionClient;
  enableReconcilerScheduler?: boolean;
  enableHeartbeat?: boolean;
  logger?: WorkerLogger;
}): Promise<ReviewWorkerRuntime> {
  const { config } = options;
  const logger = options.logger ?? console;

  const githubClients =
    options.prClient && options.checksClient
      ? { prClient: options.prClient, checksClient: options.checksClient }
      : createGitHubClients({
          appId: config.githubAppId,
          privateKey: config.githubPrivateKey,
        });

  const groqClient = options.groqClient ?? createDefaultGroqClient(config.groqApiKey);

  const workerConnection = createRedisWorkerConnection({
    redisUrl: config.redis.redisUrl,
    logger: {
      log: (m) => logger.log(m),
      error: (m) => logger.error(m),
    },
  });

  const commandConnection = createRedisWorkerConnection({
    redisUrl: config.redis.redisUrl,
    logger: {
      log: (m) => logger.log(m),
      error: (m) => logger.error(m),
    },
  });

  const queue = new Queue<ReviewJobPayload>(config.redis.queueName, {
    connection: commandConnection,
    ...(config.redis.queuePrefix ? { prefix: config.redis.queuePrefix } : {}),
  });
  queue.on('error', (err) => {
    logger.error(`Worker queue error: ${sanitizeSingleLine(redactRedisUrl(err.message), 200)}`);
  });

  await queue.setGlobalConcurrency(config.queueGlobalConcurrency).catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error(`Failed to apply queue global concurrency: ${sanitizeSingleLine(redactRedisUrl(msg), 200)}`);
  });

  const modelLimiter = new RedisModelConcurrencyLimiter(
    commandConnection,
    config.redis,
    config.maxConcurrentModelCalls,
    {
      leaseTtlMs: config.modelLeaseTtlMs,
      maxCooldownMs: config.maxRateLimitCooldownMs,
      logger,
    }
  );

  const accountBudget = new RedisGroqAccountBudget(commandConnection, config.redis, {
    tpmLimit: config.groqTpmLimit,
    rpmLimit: config.groqRpmLimit,
    reservationTtlMs: config.modelLeaseTtlMs,
    maxCooldownMs: config.maxRateLimitCooldownMs,
    logger,
  });

  const stateStore = new RedisCheckRunStateStore(commandConnection, config.redis);
  const publishLock = new RedisPublishLockManager(commandConnection, config.redis, {
    defaultTtlMs: config.publishLockTtlMs,
  });

  const publisher = new CheckRunPublisher({
    checksClient: githubClients.checksClient,
    registry: stateStore,
    config: {
      appId: config.githubAppId,
      checkRunName: config.checkRunName,
      requestTimeoutMs: config.checkRunRequestTimeoutMs,
      publishBudgetMs: config.checkRunPublishBudgetMs,
    },
    logger,
  });

  const shutdownController = new AbortController();
  const workerInstanceId = `worker_${crypto.randomUUID().slice(0, 8)}`;

  if (options.enableHeartbeat !== false) {
    await writeWorkerHeartbeat(
      commandConnection,
      config.redis,
      workerInstanceId,
      config.workerHeartbeatTtlSec
    ).catch(() => {});
  }
  const heartbeatIntervalMs = Math.max(5000, Math.floor((config.workerHeartbeatTtlSec * 1000) / 2));
  const heartbeatTimer =
    options.enableHeartbeat !== false
      ? setInterval(() => {
          void writeWorkerHeartbeat(
            commandConnection,
            config.redis,
            workerInstanceId,
            config.workerHeartbeatTtlSec
          ).catch(() => {});
        }, heartbeatIntervalMs)
      : undefined;
  heartbeatTimer?.unref();

  const deps: WorkerJobDependencies = {
    config,
    prClient: githubClients.prClient,
    checksClient: githubClients.checksClient,
    publisher,
    groqClient,
    modelLimiter,
    accountBudget,
    publishLock,
    redis: commandConnection,
    queueConfig: config.redis,
    shutdownSignal: shutdownController.signal,
    logger,
  };

  if (options.enableReconcilerScheduler !== false) {
    await registerReconcilerScheduler(queue, config).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error(
        `Failed to register orphan reconciler scheduler: ${sanitizeSingleLine(redactRedisUrl(msg), 200)}`
      );
    });
  }

  const worker = new Worker<ReviewJobPayload, WorkerReviewJobResult>(
    config.redis.queueName,
    async (job, token) => {
      if (job.name === RECONCILER_JOB_NAME) {
        const summary = await runOrphanCheckRunReconciler({
          redis: commandConnection,
          queue,
          stateStore,
          checksClient: githubClients.checksClient,
          prClient: githubClients.prClient,
          publisher,
          config,
          logger,
        });
        return {
          status: 'completed',
          jobId: job.id ?? RECONCILER_JOB_NAME,
          deliveryId: 'reconciler',
          headSha: '0'.repeat(40),
          findingsCount: summary.scanned,
          postedAnnotations: summary.reconciledInterrupted + summary.reconciledSuperseded,
        };
      }
      return executeWorkerReviewJob(job, token, deps);
    },
    {
      connection: workerConnection,
      ...(config.redis.queuePrefix ? { prefix: config.redis.queuePrefix } : {}),
      concurrency: config.workerConcurrency,
      lockDuration: config.workerLockDurationMs,
      stalledInterval: config.workerStalledIntervalMs,
      drainDelay: config.workerDrainDelaySec,
      maxStalledCount: 1,
      name: REVIEW_JOB_NAME,
    }
  );

  worker.on('error', (err) => {
    logger.error(`BullMQ worker error: ${sanitizeSingleLine(redactRedisUrl(err.message), 200)}`);
  });

  worker.on('stalled', (jobId) => {
    logger.error(`BullMQ job stalled: jobId=${sanitizeSingleLine(jobId, 80)}`);
  });

  worker.on('failed', (job, err) => {
    const jobId = job?.id ?? 'unknown';
    logger.error(
      `BullMQ job failed: jobId=${sanitizeSingleLine(jobId, 80)} attempts=${job?.attemptsMade ?? 0} error="${sanitizeSingleLine(redactRedisUrl(err.message), 200)}"`
    );
    if (job) {
      void finalizeFailedOrStalledJobCheckRun({
        job,
        err,
        stateStore,
        publisher,
        config,
        logger,
      });
    }
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
    shutdownController.abort();
    await worker.close().catch(() => {});
    await publishLock.releaseAllOwned().catch(() => {});
    await modelLimiter.releaseAllOwned().catch(() => {});
    await accountBudget.releaseAllOwned().catch(() => {});
    await clearWorkerHeartbeat(commandConnection, config.redis);
    await queue.close().catch(() => {});
    await closeRedisConnection(workerConnection, 2000);
    await closeRedisConnection(commandConnection, 2000);
  };

  return {
    config,
    worker,
    queue,
    workerConnection,
    commandConnection,
    modelLimiter,
    accountBudget,
    close,
  };
}

async function runCli(): Promise<void> {
  let config: WorkerConfig;
  try {
    config = startWorkerEntrypoint(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Worker startup configuration error.');
    process.exit(1);
    return;
  }

  const runtime = await createReviewWorkerRuntime({ config });
  console.log(
    `CodeSage worker started (queue=${config.redis.queueName}, redis=${redactRedisUrl(config.redis.redisUrl)}, model=${config.groqModel}, workerConcurrency=${config.workerConcurrency}, modelCallsLimit=${config.maxConcurrentModelCalls}, deadlineMs=${config.reviewDeadlineMs}, drainDelaySec=${config.workerDrainDelaySec}, stalledIntervalMs=${config.workerStalledIntervalMs}).`
  );

  const onSignal = (sig: string) => {
    console.log(`Worker received ${sig}, shutting down gracefully...`);
    const forceTimer = setTimeout(() => process.exit(1), config.workerShutdownGraceMs);
    forceTimer.unref();
    void runtime.close().finally(() => {
      clearTimeout(forceTimer);
      process.exit(0);
    });
  };

  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGBREAK', () => onSignal('SIGBREAK'));
  process.on('SIGHUP', () => onSignal('SIGHUP'));
}

if (require.main === module) {
  void runCli();
}
