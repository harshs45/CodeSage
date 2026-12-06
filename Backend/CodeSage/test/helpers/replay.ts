import http from 'node:http';
import { AddressInfo } from 'node:net';
import { AppDependencies, CodeSageApp, createApp } from '../../src/app';
import { buildCheckOutput, buildInterruptedCheckOutput, buildSupersededCheckOutput } from '../../src/checks/checkOutputBuilder';
import { CheckRunPublisher, OpenCheckRunRegistry } from '../../src/checks/checkRunPublisher';
import {
  ApiConfig,
  AppConfig,
  DEFAULT_COMPLETED_JOB_MAX_COUNT,
  DEFAULT_COMPLETED_JOB_RETENTION_SEC,
  DEFAULT_ENQUEUE_TIMEOUT_MS,
  DEFAULT_FAILED_JOB_MAX_COUNT,
  DEFAULT_FAILED_JOB_RETENTION_SEC,
  DEFAULT_LOCAL_REDIS_URL,
  DEFAULT_QUEUE_NAME,
} from '../../src/config';
import { GitHubChecksClient, GitHubPullRequestClient } from '../../src/github';
import { formatReviewLogBlock } from '../../src/logging/reviewLogger';
import { CheckPublishOutcome, ReviewInput, ReviewResult } from '../../src/types';
import { DeliveryDedupeCache } from '../../src/webhook/deliveryCache';
import { InProcessReviewScheduler } from '../../src/webhook/reviewScheduler';
import { computeGitHubSignature } from '../../src/webhook/verifySignature';

export function createTestConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  return {
    port: 0,
    githubWebhookSecret: 'test-only-webhook-secret-123456',
    githubAppId: '4737427',
    shutdownGraceMs: 2000,
    readyCheckTimeoutMs: 1000,
    workerHeartbeatTtlSec: 60,
    redis: {
      redisUrl: DEFAULT_LOCAL_REDIS_URL,
      queueName: DEFAULT_QUEUE_NAME,
      enqueueTimeoutMs: DEFAULT_ENQUEUE_TIMEOUT_MS,
      completedJobRetentionSec: DEFAULT_COMPLETED_JOB_RETENTION_SEC,
      completedJobMaxCount: DEFAULT_COMPLETED_JOB_MAX_COUNT,
      failedJobRetentionSec: DEFAULT_FAILED_JOB_RETENTION_SEC,
      failedJobMaxCount: DEFAULT_FAILED_JOB_MAX_COUNT,
    },
    ...overrides,
  };
}

export function createLegacyTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    githubWebhookSecret: 'test-only-webhook-secret-123456',
    githubAppId: '4737427',
    githubPrivateKey: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    groqApiKey: 'test-only-groq-key',
    groqModel: 'test-model',
    groqUseJsonMode: true,
    maxFilesPerReview: 30,
    maxCharsPerPatch: 12000,
    maxTotalCharsPerReview: 60000,
    maxUserPromptCharsPerRequest: 10000,
    maxFilesPerRequest: 6,
    maxRequestsPerReview: 12,
    maxModelOutputTokens: 4096,
    maxConcurrentModelCalls: 2,
    maxReviewTokenBudget: 24000,
    maxReviewCostUsd: 0.25,
    modelInputCostPer1MTokens: 0.15,
    modelOutputCostPer1MTokens: 0.6,
    groqRequestTimeoutMs: 60000,
    reviewDeadlineMs: 180000,
    maxConcurrentReviews: 2,
    maxQueuedReviews: 10,
    deliveryCacheTtlMs: 3600000,
    deliveryCacheMaxSize: 1000,
    shutdownGraceMs: 2000,
    checkRunEnabled: false,
    checkRunName: 'CodeSage Review',
    maxAnnotationsPerRun: 200,
    checkRunRequestTimeoutMs: 15000,
    checkRunPublishBudgetMs: 45000,
    ...overrides,
  };
}

export interface StartedTestServer {
  baseUrl: string;
  codeSageApp: CodeSageApp;
  close: () => Promise<void>;
}

export async function startTestServer(deps: AppDependencies): Promise<StartedTestServer> {
  const codeSageApp = createApp(deps);
  const server = http.createServer(codeSageApp.app);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    codeSageApp,
    close: async () => {
      await codeSageApp.shutdown();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

/**
 * Test-only bridge for historical Phase 2 lifecycle fixture tests.
 * Routes signed HTTP webhooks through the real Phase 4 createApp endpoint and runs
 * mocked GitHub/Groq/Checks handlers in-process during test execution.
 */
export async function startPhase2TestServer(deps: {
  config: AppConfig;
  githubClient: GitHubPullRequestClient;
  checksClient?: GitHubChecksClient;
  reviewer: {
    review: (
      input: ReviewInput,
      headSha: string,
      options?: { hitFileListingCap?: boolean; signal?: AbortSignal }
    ) => Promise<ReviewResult>;
  };
  logger?: { log: (m: string) => void; error: (m: string) => void };
}): Promise<
  Omit<StartedTestServer, 'codeSageApp'> & {
    codeSageApp: CodeSageApp & { getSchedulerState: () => { active: number; queued: number } };
  }
> {
  const logger = deps.logger ?? { log: () => {}, error: () => {} };
  const openRegistry = new OpenCheckRunRegistry();
  const dedupeCache = new DeliveryDedupeCache({
    ttlMs: deps.config.deliveryCacheTtlMs,
    maxSize: deps.config.deliveryCacheMaxSize,
  });
  const publisher =
    deps.config.checkRunEnabled && deps.checksClient
      ? new CheckRunPublisher({
          checksClient: deps.checksClient,
          registry: openRegistry,
          logger,
          config: {
            appId: deps.config.githubAppId,
            checkRunName: deps.config.checkRunName,
            requestTimeoutMs: deps.config.checkRunRequestTimeoutMs,
            publishBudgetMs: deps.config.checkRunPublishBudgetMs,
          },
        })
      : null;

  const scheduler = new InProcessReviewScheduler({
    maxConcurrent: deps.config.maxConcurrentReviews,
    maxQueued: deps.config.maxQueuedReviews,
    logger,
    onBeforeShutdownCompletion: publisher
      ? () => publisher.completeOpenRunsOnShutdown('Server shutting down')
      : undefined,
  });

  const apiConfig = createTestConfig({
    port: deps.config.port,
    githubWebhookSecret: deps.config.githubWebhookSecret,
    githubAppId: deps.config.githubAppId,
    shutdownGraceMs: deps.config.shutdownGraceMs,
  });

  const codeSageApp = createApp({
    config: apiConfig,
    logger,
    enqueueFn: async (jobPayload) => {
      if (!dedupeCache.tryAcquire(jobPayload.deliveryId)) {
        return { outcome: 'duplicate', jobId: `dup_${jobPayload.deliveryId}`, existingState: 'completed' };
      }
      const prKey = `${jobPayload.repositoryOwner}/${jobPayload.repositoryName}#${jobPayload.pullRequestNumber}`;
      const outcome = scheduler.enqueue({
        deliveryId: jobPayload.deliveryId,
        prKey,
        headSha: jobPayload.headSha,
        onSupersededBeforeStart: () => {
          dedupeCache.markDone(jobPayload.deliveryId);
        },
        onOverloaded: () => {
          dedupeCache.releaseFailed(jobPayload.deliveryId);
        },
        onAbandoned: () => {
          dedupeCache.releaseFailed(jobPayload.deliveryId);
        },
        run: async (ctx) => {
          const startedAt = Date.now();
          let activeCheckRunId: number | null = null;
          const finishRun = async (out: ReturnType<typeof buildCheckOutput>, res?: ReviewResult): Promise<CheckPublishOutcome | null> => {
            if (!publisher || activeCheckRunId === null) return null;
            return publisher.completeCheckRun({
              checkRunId: activeCheckRunId,
              installationId: jobPayload.installationId,
              owner: jobPayload.repositoryOwner,
              repo: jobPayload.repositoryName,
              deliveryId: jobPayload.deliveryId,
              output: out,
              reviewResult: res,
              outputContext: {
                headSha: jobPayload.headSha,
                model: deps.config.groqModel,
                durationMs: Date.now() - startedAt,
                maxAnnotations: deps.config.maxAnnotationsPerRun,
              },
            });
          };
          try {
            if (publisher) {
              const started = await publisher.prepareAndStartCheckRun({
                installationId: jobPayload.installationId,
                owner: jobPayload.repositoryOwner,
                repo: jobPayload.repositoryName,
                repoId: jobPayload.repositoryId,
                pullNumber: jobPayload.pullRequestNumber,
                headSha: jobPayload.headSha,
                deliveryId: jobPayload.deliveryId,
                isFork: jobPayload.headSha.includes('fork'),
                signal: ctx.signal,
              });
              if (started.status === 'already_reviewed') {
                dedupeCache.markDone(jobPayload.deliveryId);
                return;
              }
              if (started.status !== 'created') {
                dedupeCache.releaseFailed(jobPayload.deliveryId);
                return;
              }
              activeCheckRunId = started.checkRunId;
            }
            const fetched = await deps.githubClient.fetchPullRequestData({
              installationId: jobPayload.installationId,
              owner: jobPayload.repositoryOwner,
              repo: jobPayload.repositoryName,
              pullNumber: jobPayload.pullRequestNumber,
              expectedHeadSha: jobPayload.headSha,
              signal: ctx.signal,
            });
            if (fetched.status !== 'ok') {
              if (fetched.status === 'superseded') {
                await finishRun(buildSupersededCheckOutput({ oldSha: jobPayload.headSha, newerSha: fetched.latestHeadSha }));
                dedupeCache.markDone(jobPayload.deliveryId);
                return;
              }
              if (fetched.status === 'aborted' || ctx.signal.aborted) {
                await finishRun(buildInterruptedCheckOutput('Review aborted'));
                dedupeCache.releaseFailed(jobPayload.deliveryId);
                return;
              }
              if (fetched.status === 'failed') {
                const fr: ReviewResult = { status: 'failed', errorCode: fetched.errorCode, safeMessage: fetched.safeMessage };
                await finishRun(buildCheckOutput(fr, { headSha: jobPayload.headSha, model: deps.config.groqModel, durationMs: Date.now() - startedAt }), fr);
              }
              dedupeCache.releaseFailed(jobPayload.deliveryId);
              return;
            }
            const rev = await deps.reviewer.review(
              { owner: jobPayload.repositoryOwner, repo: jobPayload.repositoryName, pull_number: jobPayload.pullRequestNumber, title: fetched.title, headSha: fetched.headSha, files: fetched.files },
              fetched.headSha,
              { hitFileListingCap: fetched.hitFileListingCap, signal: ctx.signal }
            );
            if (ctx.isSuperseded()) {
              await finishRun(buildSupersededCheckOutput({ oldSha: fetched.headSha, newerSha: ctx.getLatestSha() ?? fetched.headSha }));
              dedupeCache.markDone(jobPayload.deliveryId);
              return;
            }
            const out = buildCheckOutput(rev, { headSha: fetched.headSha, model: deps.config.groqModel, durationMs: Date.now() - startedAt, maxAnnotations: deps.config.maxAnnotationsPerRun });
            const pub = await finishRun(out, rev);
            logger.log(formatReviewLogBlock(rev, { owner: jobPayload.repositoryOwner, repo: jobPayload.repositoryName, pullNumber: jobPayload.pullRequestNumber, headSha: fetched.headSha, deliveryId: jobPayload.deliveryId, durationMs: Date.now() - startedAt }));
            const pubOk = pub === null || (pub.status !== 'failed' && pub.status !== 'interrupted');
            if (rev.status === 'success' && pubOk) {
              dedupeCache.markDone(jobPayload.deliveryId);
            } else {
              dedupeCache.releaseFailed(jobPayload.deliveryId);
            }
          } catch (err) {
            const fr: ReviewResult = { status: 'failed', errorCode: 'UNEXPECTED_ERROR', safeMessage: err instanceof Error ? err.message : 'Unexpected error' };
            await finishRun(buildCheckOutput(fr, { headSha: jobPayload.headSha, model: deps.config.groqModel, durationMs: Date.now() - startedAt }), fr).catch(() => {});
            dedupeCache.releaseFailed(jobPayload.deliveryId);
          }
        },
      });
      if (outcome === 'shutting_down') {
        throw new Error('Server is shutting down');
      }
      return { outcome: 'enqueued', jobId: `p2_${jobPayload.deliveryId}` };
    },
  });

  const server = http.createServer(codeSageApp.app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    codeSageApp: {
      ...codeSageApp,
      getSchedulerState: () => ({
        active: scheduler.getActiveCount(),
        queued: scheduler.getQueuedCount(),
      }),
    },
    close: async () => {
      await scheduler.shutdown(deps.config.shutdownGraceMs);
      await codeSageApp.shutdown();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface ReplayRequestOptions {
  baseUrl: string;
  rawBody: Buffer | string;
  secret?: string;
  signatureHeader?: string;
  event?: string;
  deliveryId?: string;
  contentType?: string;
}

export async function sendSignedWebhook(options: ReplayRequestOptions): Promise<{
  status: number;
  body: unknown;
}> {
  const rawBuffer = Buffer.isBuffer(options.rawBody)
    ? options.rawBody
    : Buffer.from(options.rawBody, 'utf8');

  const headers: Record<string, string> = {};
  if (options.contentType !== '') {
    headers['content-type'] = options.contentType ?? 'application/json';
  }
  if (options.event !== undefined) {
    headers['x-github-event'] = options.event;
  }
  if (options.deliveryId !== undefined) {
    headers['x-github-delivery'] = options.deliveryId;
  }
  if (options.signatureHeader !== undefined) {
    headers['x-hub-signature-256'] = options.signatureHeader;
  } else if (options.secret !== undefined) {
    headers['x-hub-signature-256'] = computeGitHubSignature(rawBuffer, options.secret);
  }

  const response = await fetch(`${options.baseUrl}/webhook/github`, {
    method: 'POST',
    headers,
    body: new Uint8Array(rawBuffer),
  });

  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // keep text
  }

  return { status: response.status, body: parsed };
}

export function buildPullRequestPayload(overrides: {
  action?: string;
  installationId?: number;
  owner?: string;
  repo?: string;
  repoId?: number;
  pullNumber?: number;
  headSha?: string;
  draft?: boolean;
  title?: string;
} = {}): Record<string, unknown> {
  return {
    action: overrides.action ?? 'opened',
    installation:
      overrides.installationId === undefined
        ? { id: 999999 }
        : { id: overrides.installationId },
    repository: {
      id: overrides.repoId ?? 1348368901,
      name: overrides.repo ?? 'CodeSage-Test',
      owner: {
        login: overrides.owner ?? 'harshs45',
      },
    },
    pull_request: {
      number: overrides.pullNumber ?? 1,
      title: overrides.title ?? 'Test PR',
      draft: overrides.draft ?? false,
      head: {
        sha: overrides.headSha ?? 'a'.repeat(40),
      },
    },
  };
}
