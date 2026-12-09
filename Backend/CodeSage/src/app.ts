import express, { NextFunction, Request, Response } from 'express';
import { Pool } from 'pg';
import { ApiConfig, isLoopbackHost } from './config';
import { redactDatabaseUrl } from './db/pool';
import {
  DashboardOverviewData,
  ListPullRequestReviewsOptions,
  ListPullRequestReviewsResult,
  PgReviewStore,
  PullRequestCoverageFilter,
  PullRequestReviewDetailResult,
  PullRequestReviewStatusFilter,
  PullRequestSortBy,
  PullRequestSortOrder,
} from './db/reviewRepository';
import {
  enqueueReviewJob,
  EnqueueReviewOutcome,
  QueueUnavailableError,
  REVIEW_JOB_SCHEMA_VERSION,
  ReviewJobPayload,
  ReviewQueueHandle,
} from './queue/reviewQueue';
import { readWorkerHeartbeatStatus } from './redis/heartbeat';
import { redactRedisUrl } from './redis/connection';
import { sanitizeSingleLine } from './sanitizer';
import { validateWebhookRequest } from './webhook/payloadValidator';
import { verifyGitHubSignature, WEBHOOK_BODY_LIMIT } from './webhook/verifySignature';

export const DEFAULT_READY_CACHE_TTL_MS = 0;

export interface AppLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

export interface ReadinessStatus {
  ready: boolean;
  redis: 'connected' | 'unavailable';
  worker: 'online' | 'offline';
}

export interface DashboardInfrastructureStatus {
  api: 'ok';
  postgresql: 'connected' | 'unavailable';
  redis: 'connected' | 'unavailable';
  worker: 'online' | 'offline' | 'unknown';
}

export interface DashboardOverviewResponse extends DashboardOverviewData {
  generatedAt: string;
  infrastructure: DashboardInfrastructureStatus;
}

export interface DashboardPullRequestsResponse extends ListPullRequestReviewsResult {
  generatedAt: string;
}

export interface DashboardPullRequestDetailResponse extends PullRequestReviewDetailResult {
  generatedAt: string;
}

export interface AppDependencies {
  config: ApiConfig;
  queueHandle?: ReviewQueueHandle;
  dbPool?: Pool;
  getOverviewDataFn?: (options: { recentLimit: number }) => Promise<DashboardOverviewData>;
  listPullRequestsFn?: (
    options: ListPullRequestReviewsOptions
  ) => Promise<ListPullRequestReviewsResult>;
  getPullRequestDetailFn?: (options: {
    reviewRunId: string;
    installationId?: number;
  }) => Promise<PullRequestReviewDetailResult | null>;
  enqueueFn?: (payload: ReviewJobPayload) => Promise<EnqueueReviewOutcome>;
  readinessCheckFn?: () => Promise<ReadinessStatus>;
  readyCacheTtlMs?: number;
  closeQueueFn?: () => Promise<void>;
  logger?: AppLogger;
}

export interface CodeSageApp {
  app: express.Express;
  shutdown: () => Promise<void>;
  getInFlightCount: () => number;
}

interface RawBodyError extends Error {
  status?: number;
  statusCode?: number;
  type?: string;
}

function isBodyTooLargeError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const e = err as RawBodyError;
  return e.status === 413 || e.statusCode === 413 || e.type === 'entity.too.large';
}

async function pingWithTimeout(
  queueHandle: ReviewQueueHandle,
  timeoutMs: number
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      queueHandle.connection.ping(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Redis ping timeout')), timeoutMs);
      }),
    ]);
    return String(result).trim().toUpperCase() === 'PONG';
  } catch {
    return false;
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function extractHostWithoutPort(rawHostHeader: string | undefined): string | null {
  if (!rawHostHeader) {
    return null;
  }
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endIdx = trimmed.indexOf(']');
    return endIdx > 0 ? trimmed.slice(1, endIdx) : null;
  }
  const colonIdx = trimmed.indexOf(':');
  return colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
}

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1'
  );
}

function isLocalLoopbackRequest(req: Request): boolean {
  if (req.headers['x-forwarded-for'] !== undefined || req.headers.forwarded !== undefined) {
    return false;
  }
  if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    return false;
  }
  const rawHostHeader = req.headers.host;
  if (rawHostHeader !== undefined) {
    const host = extractHostWithoutPort(rawHostHeader);
    if (!host || !isLoopbackHost(host)) {
      return false;
    }
  }
  return true;
}

export function createApp(deps: AppDependencies): CodeSageApp {
  const logger = deps.logger ?? console;
  const app = express();
  const inFlightEnqueues = new Set<Promise<unknown>>();
  let shuttingDown = false;
  const readyCacheTtlMs = Math.max(0, deps.readyCacheTtlMs ?? DEFAULT_READY_CACHE_TTL_MS);
  let cachedReadiness: { value: ReadinessStatus; expiresAtMs: number } | null = null;

  const enqueueReview =
    deps.enqueueFn ??
    (async (payload: ReviewJobPayload) => {
      if (!deps.queueHandle) {
        throw new QueueUnavailableError('Review queue not initialized.');
      }
      return enqueueReviewJob(deps.queueHandle, payload);
    });

  const probeReadinessUncached =
    deps.readinessCheckFn ??
    (async (): Promise<ReadinessStatus> => {
      if (!deps.queueHandle || shuttingDown) {
        return { ready: false, redis: 'unavailable', worker: 'offline' };
      }
      const redisOk = await pingWithTimeout(deps.queueHandle, deps.config.readyCheckTimeoutMs);
      if (!redisOk) {
        return { ready: false, redis: 'unavailable', worker: 'offline' };
      }
      const worker = await readWorkerHeartbeatStatus(deps.queueHandle.connection, deps.config.redis);
      return { ready: true, redis: 'connected', worker };
    });

  const checkReadiness = async (): Promise<ReadinessStatus> => {
    const now = Date.now();
    if (readyCacheTtlMs > 0 && cachedReadiness && now < cachedReadiness.expiresAtMs) {
      return cachedReadiness.value;
    }
    const status = await probeReadinessUncached();
    if (readyCacheTtlMs > 0) {
      cachedReadiness = { value: status, expiresAtMs: now + readyCacheTtlMs };
    }
    return status;
  };

  // Liveness endpoint must remain fast and never touch Redis, Groq, or GitHub.
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  // Readiness endpoint checks Redis connectivity plus informational worker heartbeat.
  app.get('/ready', async (_req: Request, res: Response) => {
    if (shuttingDown) {
      return res.status(503).json({ status: 'not_ready', redis: 'unavailable', worker: 'offline' });
    }
    const status = await checkReadiness().catch(
      (): ReadinessStatus => ({ ready: false, redis: 'unavailable', worker: 'offline' })
    );
    if (!status.ready) {
      return res.status(503).json({
        status: 'not_ready',
        redis: status.redis,
        worker: status.worker,
      });
    }
    return res.status(200).json({
      status: 'ready',
      redis: status.redis,
      worker: status.worker,
    });
  });

  // Local-development-only, read-only dashboard overview API (disabled by default; never public).
  app.get('/api/overview', async (req: Request, res: Response) => {
    if (deps.config.dashboardApiEnabled !== true) {
      return res.status(404).json({ error: 'Not found' });
    }

    if (!isLocalLoopbackRequest(req)) {
      return res.status(403).json({ error: 'Dashboard API is restricted to localhost' });
    }

    const rawLimit = req.query.limit;
    let recentLimit = 10;
    if (rawLimit !== undefined) {
      const limitStr = typeof rawLimit === 'string' ? rawLimit.trim() : '';
      const parsed = Number(limitStr);
      if (!/^\d+$/.test(limitStr) || !Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        return res.status(400).json({
          error: 'Invalid limit parameter: expected an integer between 1 and 50.',
        });
      }
      recentLimit = parsed;
    }

    if (!deps.getOverviewDataFn && !deps.dbPool) {
      return res.status(503).json({ error: 'Overview database is not configured' });
    }

    try {
      const overviewPromise = deps.getOverviewDataFn
        ? deps.getOverviewDataFn({ recentLimit })
        : new PgReviewStore(deps.dbPool!).getDashboardOverview({ recentLimit });

      const infraPromise = (async (): Promise<{
        redis: 'connected' | 'unavailable';
        worker: 'online' | 'offline' | 'unknown';
      }> => {
        if (!deps.queueHandle) {
          return { redis: 'unavailable', worker: 'unknown' };
        }
        const redisOk = await pingWithTimeout(deps.queueHandle, deps.config.readyCheckTimeoutMs);
        if (!redisOk) {
          return { redis: 'unavailable', worker: 'unknown' };
        }
        const worker = await readWorkerHeartbeatStatus(
          deps.queueHandle.connection,
          deps.config.redis
        );
        return { redis: 'connected', worker };
      })();

      const [overviewData, infraStatus] = await Promise.all([overviewPromise, infraPromise]);

      const payload: DashboardOverviewResponse = {
        generatedAt: new Date().toISOString(),
        ...overviewData,
        infrastructure: {
          api: 'ok',
          postgresql: 'connected',
          redis: infraStatus.redis,
          worker: infraStatus.worker,
        },
      };

      return res.status(200).json(payload);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Database overview error';
      const safeReason = sanitizeSingleLine(redactDatabaseUrl(rawMsg), 200);
      logger.error(`DASHBOARD_OVERVIEW_ERROR reason="${safeReason}"`);
      return res.status(503).json({ error: 'Overview data temporarily unavailable' });
    }
  });

  const ALLOWED_PR_STATUSES = new Set<PullRequestReviewStatusFilter>([
    'all',
    'in_progress',
    'completed',
    'failed',
    'superseded',
    'interrupted',
    'closed_pr',
    'expired',
  ]);
  const ALLOWED_PR_COVERAGE = new Set<PullRequestCoverageFilter>(['all', 'FULL', 'PARTIAL']);
  const ALLOWED_PR_SORT_BY = new Set<PullRequestSortBy>(['recent', 'findings', 'pr_number']);
  const ALLOWED_PR_SORT_ORDER = new Set<PullRequestSortOrder>(['asc', 'desc']);
  const REVIEW_RUN_UUID_REGEX =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // Local-development-only, read-only Pull Requests list endpoint.
  app.get('/api/pull-requests', async (req: Request, res: Response) => {
    if (deps.config.dashboardApiEnabled !== true) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (!isLocalLoopbackRequest(req)) {
      return res.status(403).json({ error: 'Dashboard API is restricted to localhost' });
    }

    let page = 1;
    if (req.query.page !== undefined) {
      const pageStr = typeof req.query.page === 'string' ? req.query.page.trim() : '';
      const parsed = Number(pageStr);
      if (!/^\d+$/.test(pageStr) || !Number.isInteger(parsed) || parsed < 1 || parsed > 10000) {
        return res.status(400).json({
          error: 'Invalid page parameter: expected an integer between 1 and 10000.',
        });
      }
      page = parsed;
    }

    let pageSize = 20;
    if (req.query.pageSize !== undefined) {
      const sizeStr = typeof req.query.pageSize === 'string' ? req.query.pageSize.trim() : '';
      const parsed = Number(sizeStr);
      if (!/^\d+$/.test(sizeStr) || !Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        return res.status(400).json({
          error: 'Invalid pageSize parameter: expected an integer between 1 and 50.',
        });
      }
      pageSize = parsed;
    }

    let q: string | undefined;
    if (req.query.q !== undefined) {
      if (typeof req.query.q !== 'string') {
        return res.status(400).json({ error: 'Invalid q parameter: expected a string.' });
      }
      const trimmedQ = req.query.q.trim();
      if (trimmedQ.length > 100) {
        return res.status(400).json({ error: 'Invalid q parameter: max length is 100 characters.' });
      }
      if (trimmedQ.length > 0) {
        q = trimmedQ;
      }
    }

    let status: PullRequestReviewStatusFilter = 'all';
    if (req.query.status !== undefined) {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      if (!ALLOWED_PR_STATUSES.has(rawStatus as PullRequestReviewStatusFilter)) {
        return res.status(400).json({ error: 'Invalid status filter.' });
      }
      status = rawStatus as PullRequestReviewStatusFilter;
    }

    let coverage: PullRequestCoverageFilter = 'all';
    if (req.query.coverage !== undefined) {
      const rawCoverage = typeof req.query.coverage === 'string' ? req.query.coverage.trim() : '';
      if (!ALLOWED_PR_COVERAGE.has(rawCoverage as PullRequestCoverageFilter)) {
        return res.status(400).json({ error: 'Invalid coverage filter.' });
      }
      coverage = rawCoverage as PullRequestCoverageFilter;
    }

    let sortBy: PullRequestSortBy = 'recent';
    if (req.query.sortBy !== undefined) {
      const rawSortBy = typeof req.query.sortBy === 'string' ? req.query.sortBy.trim() : '';
      if (!ALLOWED_PR_SORT_BY.has(rawSortBy as PullRequestSortBy)) {
        return res.status(400).json({ error: 'Invalid sortBy parameter.' });
      }
      sortBy = rawSortBy as PullRequestSortBy;
    }

    let sortOrder: PullRequestSortOrder = 'desc';
    if (req.query.sortOrder !== undefined) {
      const rawOrder = typeof req.query.sortOrder === 'string' ? req.query.sortOrder.trim() : '';
      if (!ALLOWED_PR_SORT_ORDER.has(rawOrder as PullRequestSortOrder)) {
        return res.status(400).json({ error: 'Invalid sortOrder parameter.' });
      }
      sortOrder = rawOrder as PullRequestSortOrder;
    }

    if (!deps.listPullRequestsFn && !deps.dbPool) {
      return res.status(503).json({ error: 'Pull requests database is not configured' });
    }

    try {
      const queryOpts: ListPullRequestReviewsOptions = {
        page,
        pageSize,
        ...(q !== undefined ? { q } : {}),
        status,
        coverage,
        sortBy,
        sortOrder,
      };
      const data = deps.listPullRequestsFn
        ? await deps.listPullRequestsFn(queryOpts)
        : await new PgReviewStore(deps.dbPool!).listPullRequestReviews(queryOpts);

      const responseBody: DashboardPullRequestsResponse = {
        generatedAt: new Date().toISOString(),
        ...data,
      };
      return res.status(200).json(responseBody);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Database query error';
      const safeReason = sanitizeSingleLine(redactDatabaseUrl(rawMsg), 200);
      logger.error(`DASHBOARD_PULL_REQUESTS_ERROR reason="${safeReason}"`);
      return res.status(503).json({ error: 'Pull requests data temporarily unavailable' });
    }
  });

  // Local-development-only, read-only Pull Request review detail endpoint.
  app.get('/api/pull-requests/:reviewRunId', async (req: Request, res: Response) => {
    if (deps.config.dashboardApiEnabled !== true) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (!isLocalLoopbackRequest(req)) {
      return res.status(403).json({ error: 'Dashboard API is restricted to localhost' });
    }

    const reviewRunId =
      typeof req.params.reviewRunId === 'string' ? req.params.reviewRunId.trim() : '';
    if (!REVIEW_RUN_UUID_REGEX.test(reviewRunId)) {
      return res.status(400).json({ error: 'Invalid reviewRunId: expected a valid UUID.' });
    }

    if (!deps.getPullRequestDetailFn && !deps.dbPool) {
      return res.status(503).json({ error: 'Pull requests database is not configured' });
    }

    try {
      const detail = deps.getPullRequestDetailFn
        ? await deps.getPullRequestDetailFn({ reviewRunId })
        : await new PgReviewStore(deps.dbPool!).getPullRequestReviewDetail({ reviewRunId });

      if (!detail) {
        return res.status(404).json({ error: 'Pull request review not found' });
      }

      const responseBody: DashboardPullRequestDetailResponse = {
        generatedAt: new Date().toISOString(),
        ...detail,
      };
      return res.status(200).json(responseBody);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : 'Database detail query error';
      const safeReason = sanitizeSingleLine(redactDatabaseUrl(rawMsg), 200);
      logger.error(`DASHBOARD_PULL_REQUEST_DETAIL_ERROR reason="${safeReason}"`);
      return res.status(503).json({ error: 'Pull request detail temporarily unavailable' });
    }
  });

  // Capture exact raw request bytes on the webhook route before any JSON parsing.
  app.post(
    '/webhook/github',
    express.raw({ type: 'application/json', limit: WEBHOOK_BODY_LIMIT }),
    async (req: Request, res: Response) => {
      const signatureHeader = req.headers['x-hub-signature-256'];

      if (!Buffer.isBuffer(req.body)) {
        if (
          typeof signatureHeader !== 'string' ||
          !/^sha256=[0-9a-f]{64}$/i.test(signatureHeader)
        ) {
          return res.status(401).json({ error: 'Invalid or missing webhook signature' });
        }
        return res
          .status(415)
          .json({ error: 'Unsupported Media Type: expected application/json' });
      }

      const isValidSignature = verifyGitHubSignature(
        req.body,
        signatureHeader,
        deps.config.githubWebhookSecret
      );
      if (!isValidSignature) {
        return res.status(401).json({ error: 'Invalid webhook signature' });
      }

      let parsedPayload: unknown;
      try {
        parsedPayload = JSON.parse(req.body.toString('utf8')) as unknown;
      } catch {
        return res.status(400).json({ error: 'Invalid JSON payload' });
      }

      const validation = validateWebhookRequest(
        req.headers['x-github-event'],
        req.headers['x-github-delivery'],
        parsedPayload,
        deps.config.githubAppId
      );

      if (validation.kind === 'invalid') {
        return res.status(400).json({ error: validation.reason });
      }

      if (validation.kind === 'ignored') {
        if (validation.isOwnCheckEvent) {
          logger.log(
            `IGNORED own check event (delivery=${sanitizeSingleLine(validation.deliveryId, 80)}, event=${sanitizeSingleLine(validation.event, 50)})`
          );
        } else {
          logger.log(
            `Webhook ignored (delivery=${sanitizeSingleLine(validation.deliveryId, 80)}, event=${sanitizeSingleLine(validation.event, 50)}): ${sanitizeSingleLine(validation.reason, 200)}`
          );
        }
        return res.status(202).json({ status: 'ignored', reason: validation.reason });
      }

      const { data } = validation;
      if (typeof data.repoId !== 'number' || !Number.isSafeInteger(data.repoId) || data.repoId < 1) {
        return res.status(400).json({ error: 'Missing numeric repository.id in pull_request payload.' });
      }

      if (shuttingDown) {
        return res.status(503).json({ error: 'Server is shutting down' });
      }

      const jobPayload: ReviewJobPayload = {
        schemaVersion: REVIEW_JOB_SCHEMA_VERSION,
        installationId: data.installationId,
        repositoryOwner: data.owner,
        repositoryName: data.repo,
        repositoryId: data.repoId,
        pullRequestNumber: data.pullNumber,
        headSha: data.headSha,
        deliveryId: data.deliveryId,
      };

      const enqueuePromise = enqueueReview(jobPayload);
      inFlightEnqueues.add(enqueuePromise);

      try {
        const outcome = await enqueuePromise;
        const prKey = `${sanitizeSingleLine(data.owner, 80)}/${sanitizeSingleLine(data.repo, 80)}#${data.pullNumber}`;

        if (outcome.outcome === 'duplicate' || outcome.outcome === 'ignored_completed') {
          logger.log(
            `Webhook deduplicated (delivery=${sanitizeSingleLine(data.deliveryId, 80)}, jobId=${outcome.jobId}, outcome=${outcome.outcome}, pr=${prKey})`
          );
          return res.status(202).json({
            status: 'duplicate',
            outcome: outcome.outcome,
            jobId: outcome.jobId,
            deliveryId: data.deliveryId,
          });
        }

        logger.log(
          `Webhook queued (delivery=${sanitizeSingleLine(data.deliveryId, 80)}, jobId=${outcome.jobId}, outcome=${outcome.outcome}, pr=${prKey})`
        );
        return res.status(202).json({
          status: 'accepted',
          outcome: outcome.outcome,
          jobId: outcome.jobId,
          deliveryId: data.deliveryId,
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : 'Queue unavailable';
        const safeReason = sanitizeSingleLine(redactRedisUrl(rawMsg), 220);
        logger.error(
          `WEBHOOK_ENQUEUE_UNAVAILABLE delivery=${sanitizeSingleLine(data.deliveryId, 80)} reason="${safeReason}"`
        );
        return res.status(503).json({ error: 'Review queue temporarily unavailable' });
      } finally {
        inFlightEnqueues.delete(enqueuePromise);
      }
    }
  );

  // Express error middleware for oversized payloads and unexpected parser errors.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (isBodyTooLargeError(err)) {
      return res.status(413).json({ error: 'Webhook payload exceeds size limit' });
    }
    if (err instanceof SyntaxError) {
      return res.status(400).json({ error: 'Malformed request body' });
    }
    if (err) {
      logger.error(
        `HTTP middleware error: ${err instanceof Error ? sanitizeSingleLine(err.message, 200) : 'Unknown error'}`
      );
      return res.status(500).json({ error: 'Internal server error' });
    }
    next();
  });

  const shutdown = async (): Promise<void> => {
    shuttingDown = true;
    const pending = Array.from(inFlightEnqueues);
    if (pending.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, deps.config.shutdownGraceMs);
        }),
      ]);
      if (timer) {
        clearTimeout(timer);
      }
    }
    if (deps.closeQueueFn) {
      await deps.closeQueueFn().catch(() => {});
    } else if (deps.queueHandle) {
      await deps.queueHandle.close().catch(() => {});
    }
  };

  return {
    app,
    shutdown,
    getInFlightCount: () => inFlightEnqueues.size,
  };
}
