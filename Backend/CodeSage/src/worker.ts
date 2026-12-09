import crypto from 'node:crypto';
import 'dotenv/config';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { CheckRunPublisher } from './checks/checkRunPublisher';
import { loadWorkerConfig, WorkerConfig } from './config';
import { closeDatabasePool, createDatabasePool, redactDatabaseUrl } from './db/pool';
import { PgReviewStore } from './db/reviewRepository';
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

export const WORKER_SHUTDOWN_SIGNALS = ['SIGINT', 'SIGBREAK', 'SIGHUP', 'SIGTERM'] as const;
export type WorkerShutdownSignal = (typeof WORKER_SHUTDOWN_SIGNALS)[number];

export interface ReviewWorkerRuntime {
  config: WorkerConfig;
  worker: Worker<ReviewJobPayload, WorkerReviewJobResult>;
  queue: Queue<ReviewJobPayload>;
  workerConnection: Redis;
  commandConnection: Redis;
  modelLimiter: RedisModelConcurrencyLimiter;
  accountBudget: RedisGroqAccountBudget;
  publishLock: RedisPublishLockManager;
  stateStore: RedisCheckRunStateStore;
  dbPool?: Pool;
  reviewStore?: PgReviewStore;
  close: (reason?: string) => Promise<void>;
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

  let dbPool: Pool | undefined;
  let reviewStore: PgReviewStore | undefined;
  if (config.database) {
    dbPool = createDatabasePool(config.database, logger);
    reviewStore = new PgReviewStore(dbPool);
    deps.reviewStore = reviewStore;
  }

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

  let closePromise: Promise<void> | null = null;
  const close = (reason = 'Worker shutdown requested.'): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }

    closePromise = (async () => {
      const graceMs = Math.min(7999, Math.max(200, config.workerShutdownGraceMs));
      const activeDrainBudgetMs = Math.max(100, Math.min(4000, Math.floor(graceMs * 0.5)));

      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
      }

      // 1. Stop taking new jobs and signal any active specialist calls to abort cleanly.
      await worker.pause(true).catch(() => {});
      shutdownController.abort();

      // 2. Give active work a bounded slice of the <8s grace window to finish or unwind.
      let finishedWithinDrain = false;
      let drainTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          worker.close().then(() => {
            finishedWithinDrain = true;
          }),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, activeDrainBudgetMs);
          }),
        ]);
      } catch {
        // Proceed to force cleanup below
      } finally {
        if (drainTimer) {
          clearTimeout(drainTimer);
        }
      }

      if (!finishedWithinDrain) {
        logger.error(
          `ABANDONED IN-FLIGHT WORK: worker drain exceeded ${activeDrainBudgetMs}ms; forcing cleanup (${sanitizeSingleLine(reason, 120)})`
        );
        await worker.close(true).catch(() => {});
      }

      // 3. Complete any Check Runs still marked open in Redis truthfully and release all owned Redis leases.
      await publisher.completeOpenRunsOnShutdown(reason).catch(() => {});
      await publishLock.releaseAllOwned().catch(() => {});
      await modelLimiter.releaseAllOwned().catch(() => {});
      await accountBudget.releaseAllOwned().catch(() => {});
      await clearWorkerHeartbeat(commandConnection, config.redis);
      await queue.close().catch(() => {});
      await closeDatabasePool(dbPool, Math.min(1500, graceMs));
      await closeRedisConnection(workerConnection, Math.min(1500, graceMs));
      await closeRedisConnection(commandConnection, Math.min(1500, graceMs));
    })();

    return closePromise;
  };

  return {
    config,
    worker,
    queue,
    workerConnection,
    commandConnection,
    modelLimiter,
    accountBudget,
    publishLock,
    stateStore,
    ...(dbPool ? { dbPool } : {}),
    ...(reviewStore ? { reviewStore } : {}),
    close,
  };
}

export interface SignalTargetLike {
  on(event: string, listener: () => void): unknown;
}

/**
 * Wires one idempotent Windows-aware shutdown path to SIGINT, SIGBREAK, SIGHUP, and SIGTERM.
 * Note: Windows Task Manager "End Task", forced console termination, or power loss skips
 * signal handlers; BullMQ stall recovery and the orphan reconciler recover those Check Runs later.
 */
export function wireWorkerSignalHandlers(
  target: SignalTargetLike,
  onShutdownSignal: (signal: WorkerShutdownSignal) => void | Promise<void>
): () => void {
  let triggered = false;
  for (const sig of WORKER_SHUTDOWN_SIGNALS) {
    target.on(sig, () => {
      if (triggered) {
        return;
      }
      triggered = true;
      void onShutdownSignal(sig);
    });
  }
  return () => triggered;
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
  console.log('================ CODESAGE HYBRID WORKER ================');
  console.log(
    `Runtime: node=${process.version} appId=${config.githubAppId} queue=${config.redis.queueName} prefix=${config.redis.queuePrefix ?? 'bull'}`
  );
  console.log(`Redis: ${redactRedisUrl(config.redis.redisUrl)}`);
  console.log(
    `Database: ${config.database ? redactDatabaseUrl(config.database.databaseUrl) : 'disabled (DATABASE_URL not set)'}`
  );
  console.log(
    `Limits: workerConcurrency=${config.workerConcurrency} queueGlobalConcurrency=${config.queueGlobalConcurrency} maxModelCalls=${config.maxConcurrentModelCalls} reviewTokenBudget=${config.maxReviewTokenBudget} groqTpm=${config.groqTpmLimit ?? 'unset'} groqRpm=${config.groqRpmLimit ?? 'unset'}`
  );
  console.log(
    `Timing: model=${config.groqModel} reviewDeadlineMs=${config.reviewDeadlineMs} lockDurationMs=${config.workerLockDurationMs} stalledIntervalMs=${config.workerStalledIntervalMs} drainDelaySec=${config.workerDrainDelaySec} jobMaxAgeMs=${config.jobMaxAgeMs} shutdownGraceMs=${config.workerShutdownGraceMs}`
  );
  console.log('========================================================');

  wireWorkerSignalHandlers(process, async (sig) => {
    console.log(`Worker received ${sig}, initiating Windows-aware graceful shutdown (<8s budget)...`);
    const forceTimer = setTimeout(() => {
      console.error(`Worker shutdown exceeded graceMs=${config.workerShutdownGraceMs}; forcing exit.`);
      process.exit(1);
    }, config.workerShutdownGraceMs);
    forceTimer.unref();

    try {
      await runtime.close(`Worker stopped via ${sig}`);
    } finally {
      clearTimeout(forceTimer);
      process.exit(0);
    }
  });
}

if (require.main === module) {
  void runCli();
}
