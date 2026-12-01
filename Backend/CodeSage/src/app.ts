import express, { NextFunction, Request, Response } from 'express';
import { AppConfig } from './config';
import { GitHubPullRequestClient } from './github';
import { formatReviewLogBlock } from './logging/reviewLogger';
import { sanitizeSingleLine } from './sanitizer';
import { ReviewInput, ReviewResult } from './types';
import { DeliveryDedupeCache } from './webhook/deliveryCache';
import { validateWebhookRequest } from './webhook/payloadValidator';
import { InProcessReviewScheduler } from './webhook/reviewScheduler';
import { verifyGitHubSignature, WEBHOOK_BODY_LIMIT } from './webhook/verifySignature';

export interface ReviewRunner {
  review(
    input: ReviewInput,
    headSha: string,
    options?: { hitFileListingCap?: boolean }
  ): Promise<ReviewResult>;
}

export interface AppLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

export interface AppDependencies {
  config: AppConfig;
  githubClient: GitHubPullRequestClient;
  reviewer: ReviewRunner;
  logger?: AppLogger;
  nowFn?: () => number;
}

export interface CodeSageApp {
  app: express.Express;
  shutdown: () => Promise<void>;
  getSchedulerState: () => { active: number; queued: number };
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

export function createApp(deps: AppDependencies): CodeSageApp {
  const logger = deps.logger ?? console;
  const app = express();

  const deliveryCache = new DeliveryDedupeCache({
    ttlMs: deps.config.deliveryCacheTtlMs,
    maxSize: deps.config.deliveryCacheMaxSize,
    nowFn: deps.nowFn,
  });

  const scheduler = new InProcessReviewScheduler({
    maxConcurrent: deps.config.maxConcurrentReviews,
    maxQueued: deps.config.maxQueuedReviews,
    logger,
  });

  // Health endpoint must remain fast and must never call GitHub or Groq.
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  // Capture exact raw request bytes on the webhook route before any JSON parsing.
  app.post(
    '/webhook/github',
    express.raw({ type: 'application/json', limit: WEBHOOK_BODY_LIMIT }),
    (req: Request, res: Response) => {
      const signatureHeader = req.headers['x-hub-signature-256'];

      if (!Buffer.isBuffer(req.body)) {
        if (typeof signatureHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(signatureHeader)) {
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
        parsedPayload
      );

      if (validation.kind === 'invalid') {
        return res.status(400).json({ error: validation.reason });
      }

      if (validation.kind === 'ignored') {
        logger.log(
          `Webhook ignored (delivery=${sanitizeSingleLine(validation.deliveryId, 80)}, event=${sanitizeSingleLine(validation.event, 50)}): ${sanitizeSingleLine(validation.reason, 200)}`
        );
        return res.status(202).json({ status: 'ignored', reason: validation.reason });
      }

      const { data } = validation;
      const prKey = `${data.owner}/${data.repo}#${data.pullNumber}`;

      if (!deliveryCache.tryAcquire(data.deliveryId)) {
        const existingState = deliveryCache.getState(data.deliveryId) ?? 'unknown';
        logger.log(
          `Duplicate delivery skipped (delivery=${sanitizeSingleLine(data.deliveryId, 80)}, state=${existingState}, pr=${sanitizeSingleLine(prKey, 150)})`
        );
        return res.status(202).json({ status: 'duplicate', deliveryId: data.deliveryId });
      }

      const enqueueOutcome = scheduler.enqueue({
        deliveryId: data.deliveryId,
        prKey,
        headSha: data.headSha,
        onSupersededBeforeStart: (latestSha) => {
          logger.log(
            `Review skipped before start (SUPERSEDED by ${sanitizeSingleLine(latestSha, 40)}, pr=${sanitizeSingleLine(prKey, 150)}, delivery=${sanitizeSingleLine(data.deliveryId, 80)})`
          );
          deliveryCache.markDone(data.deliveryId);
        },
        onOverloaded: () => {
          deliveryCache.releaseFailed(data.deliveryId);
        },
        onAbandoned: () => {
          deliveryCache.releaseFailed(data.deliveryId);
        },
        run: async (ctx) => {
          const startedAt = Date.now();
          try {
            const fetchResult = await deps.githubClient.fetchPullRequestData({
              installationId: data.installationId,
              owner: data.owner,
              repo: data.repo,
              pullNumber: data.pullNumber,
              expectedHeadSha: data.headSha,
            });

            if (fetchResult.status === 'superseded') {
              logger.log(
                `SUPERSEDED during GitHub fetch for ${sanitizeSingleLine(prKey, 150)} expected=${sanitizeSingleLine(data.headSha, 40)} actual=${sanitizeSingleLine(fetchResult.latestHeadSha, 40)} (delivery=${sanitizeSingleLine(data.deliveryId, 80)})`
              );
              deliveryCache.markDone(data.deliveryId);
              return;
            }

            if (fetchResult.status === 'failed') {
              const failedResult: ReviewResult = {
                status: 'failed',
                errorCode: fetchResult.errorCode,
                safeMessage: fetchResult.safeMessage,
              };
              logger.error(
                formatReviewLogBlock(failedResult, {
                  owner: data.owner,
                  repo: data.repo,
                  pullNumber: data.pullNumber,
                  headSha: data.headSha,
                  deliveryId: data.deliveryId,
                  durationMs: Date.now() - startedAt,
                  superseded: ctx.isSuperseded(),
                  supersededBySha: ctx.getLatestSha(),
                })
              );
              deliveryCache.releaseFailed(data.deliveryId);
              return;
            }

            const reviewInput: ReviewInput = {
              owner: data.owner,
              repo: data.repo,
              pull_number: data.pullNumber,
              title: fetchResult.title,
              headSha: fetchResult.headSha,
              files: fetchResult.files,
            };

            const reviewResult = await deps.reviewer.review(reviewInput, fetchResult.headSha, {
              hitFileListingCap: fetchResult.hitFileListingCap,
            });

            const superseded = ctx.isSuperseded();
            const supersededBySha = ctx.getLatestSha();

            const logBlock = formatReviewLogBlock(reviewResult, {
              owner: data.owner,
              repo: data.repo,
              pullNumber: data.pullNumber,
              headSha: fetchResult.headSha,
              deliveryId: data.deliveryId,
              durationMs: Date.now() - startedAt,
              superseded,
              supersededBySha,
            });

            if (reviewResult.status === 'success') {
              logger.log(logBlock);
              deliveryCache.markDone(data.deliveryId);
            } else {
              logger.error(logBlock);
              deliveryCache.releaseFailed(data.deliveryId);
            }
          } catch (err) {
            const safeMsg =
              err instanceof Error
                ? sanitizeSingleLine(err.message, 300)
                : 'Unexpected background processing error.';
            const failedResult: ReviewResult = {
              status: 'failed',
              errorCode: 'UNEXPECTED_ERROR',
              safeMessage: safeMsg,
            };
            logger.error(
              formatReviewLogBlock(failedResult, {
                owner: data.owner,
                repo: data.repo,
                pullNumber: data.pullNumber,
                headSha: data.headSha,
                deliveryId: data.deliveryId,
                durationMs: Date.now() - startedAt,
                superseded: ctx.isSuperseded(),
                supersededBySha: ctx.getLatestSha(),
              })
            );
            deliveryCache.releaseFailed(data.deliveryId);
          }
        },
      });

      if (enqueueOutcome === 'shutting_down') {
        return res.status(503).json({ error: 'Server is shutting down' });
      }

      return res.status(202).json({
        status: enqueueOutcome === 'overloaded' ? 'overloaded' : 'accepted',
        deliveryId: data.deliveryId,
      });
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

  return {
    app,
    shutdown: () => scheduler.shutdown(deps.config.shutdownGraceMs),
    getSchedulerState: () => ({
      active: scheduler.getActiveCount(),
      queued: scheduler.getQueuedCount(),
    }),
  };
}
