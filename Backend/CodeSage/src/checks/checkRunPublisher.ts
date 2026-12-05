import { classifyGitHubError, GitHubChecksClient, RemoteAnnotation } from '../github';
import { sanitizeSingleLine } from '../sanitizer';
import {
  CheckAnnotationInput,
  CheckPublishOutcome,
  CheckRunOutputPayload,
  ReviewResult,
} from '../types';
import {
  ANNOTATION_BATCH_SIZE,
  batchAnnotations,
  BuildCheckOutputContext,
  buildInterruptedCheckOutput,
  buildPartialPublishingCheckOutput,
  buildSkippedBusyCheckOutput,
  PREVIOUS_INTERRUPTED_TITLE,
  REVIEW_COMPLETE_TITLE_PREFIX,
} from './checkOutputBuilder';

export interface OpenCheckRunEntry {
  checkRunId: number;
  installationId: number;
  owner: string;
  repo: string;
  headSha: string;
  deliveryId: string;
}

export type CheckRunCompletionClaim = 'claimed' | 'untracked' | 'already_completed';

/**
 * Small in-memory registry of open `in_progress` Check Runs (identifiers only; no payloads or code).
 */
export class OpenCheckRunRegistry {
  private readonly openRuns = new Map<number, OpenCheckRunEntry>();
  private readonly completedIds = new Set<number>();
  private readonly maxCompletedHistory = 10000;

  register(entry: OpenCheckRunEntry): void {
    this.openRuns.set(entry.checkRunId, entry);
  }

  unregister(checkRunId: number): void {
    this.openRuns.delete(checkRunId);
  }

  isCompleted(checkRunId: number): boolean {
    return this.completedIds.has(checkRunId);
  }

  /**
   * Atomically claims completion ownership for a Check Run so concurrent shutdown
   * and normal completion paths cannot both issue `status: 'completed'` updates.
   */
  claimCompletion(checkRunId: number): CheckRunCompletionClaim {
    if (this.completedIds.has(checkRunId)) {
      return 'already_completed';
    }
    this.recordCompleted(checkRunId);
    if (this.openRuns.delete(checkRunId)) {
      return 'claimed';
    }
    return 'untracked';
  }

  /**
   * Atomically drains and claims all currently open Check Runs for shutdown finalization.
   */
  claimAllOpen(): OpenCheckRunEntry[] {
    const entries = Array.from(this.openRuns.values());
    for (const entry of entries) {
      this.openRuns.delete(entry.checkRunId);
      this.recordCompleted(entry.checkRunId);
    }
    return entries;
  }

  listOpen(): OpenCheckRunEntry[] {
    return Array.from(this.openRuns.values());
  }

  size(): number {
    return this.openRuns.size;
  }

  private recordCompleted(checkRunId: number): void {
    this.completedIds.add(checkRunId);
    if (this.completedIds.size > this.maxCompletedHistory) {
      const oldest = this.completedIds.values().next().value;
      if (oldest !== undefined) {
        this.completedIds.delete(oldest);
      }
    }
  }
}

export interface PublisherLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

export interface CheckRunPublisherConfig {
  appId: string;
  checkRunName: string;
  requestTimeoutMs: number;
  publishBudgetMs: number;
  maxAttempts?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  randomFn?: () => number;
}

export function buildExternalId(
  repoId: number | string,
  pullNumber: number,
  headSha: string
): string {
  return `codesage:v1:${repoId}:${pullNumber}:${headSha}`;
}

interface HttpErrorLike {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
  response?: {
    headers?: Record<string, string | number | undefined>;
  };
}

function getHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && 'status' in err) {
    const s = (err as HttpErrorLike).status;
    return typeof s === 'number' ? s : undefined;
  }
  return undefined;
}

function isRetryableHttpFailure(err: unknown): boolean {
  const status = getHttpStatus(err);
  return status === 429 || (status !== undefined && status >= 500);
}

function isAmbiguousTransportFailure(err: unknown): boolean {
  if (getHttpStatus(err) !== undefined) {
    return false;
  }
  if (typeof err === 'object' && err !== null) {
    const e = err as HttpErrorLike;
    if (
      e.name === 'AbortError' ||
      e.code === 'ABORT_ERR' ||
      e.code === 'ETIMEDOUT' ||
      e.code === 'ECONNRESET' ||
      e.code === 'EPIPE' ||
      e.code === 'ECONNREFUSED' ||
      e.code === 'UND_ERR_SOCKET'
    ) {
      return true;
    }
    if (typeof e.message === 'string' && /timeout|timed out|aborted|network|reset|socket/i.test(e.message)) {
      return true;
    }
  }
  return true;
}

function parseGitHubRetryDelayMs(err: unknown, attempt: number, randomFn: () => number): number {
  const jitter = Math.floor(randomFn() * 200);
  if (typeof err === 'object' && err !== null && 'response' in err) {
    const headers = (err as HttpErrorLike).response?.headers;
    if (headers) {
      const retryAfter = headers['retry-after'];
      if (retryAfter !== undefined) {
        const sec = Number(retryAfter);
        if (Number.isFinite(sec) && sec >= 0) {
          return Math.round(sec * 1000) + jitter;
        }
      }
      const remaining = headers['x-ratelimit-remaining'];
      const reset = headers['x-ratelimit-reset'];
      if (String(remaining) === '0' && reset !== undefined) {
        const resetSec = Number(reset);
        if (Number.isFinite(resetSec)) {
          const waitMs = Math.max(0, resetSec * 1000 - Date.now());
          return Math.min(waitMs, 15000) + jitter;
        }
      }
    }
  }
  return 400 * Math.pow(2, attempt - 1) + jitter;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function annotationsMatch(remote: RemoteAnnotation, expected: CheckAnnotationInput): boolean {
  return (
    remote.path === expected.path &&
    remote.start_line === expected.start_line &&
    remote.end_line === expected.end_line &&
    remote.annotation_level === expected.annotation_level &&
    (remote.title ?? '') === expected.title &&
    (remote.message ?? '') === expected.message
  );
}

/**
 * Reconciles remote annotations against the expected deterministic sequence.
 * Never relies on count alone; verifies exact ordered tuple equality for the entire prefix.
 * Returns the verified confirmed count (>= confirmedCount), or null if reconciliation is unsafe.
 */
export function reconcileAnnotationPrefix(
  remote: RemoteAnnotation[],
  expected: CheckAnnotationInput[],
  confirmedCount: number
): number | null {
  if (remote.length < confirmedCount || remote.length > expected.length) {
    return null;
  }
  for (let i = 0; i < remote.length; i++) {
    if (!annotationsMatch(remote[i], expected[i])) {
      return null;
    }
  }
  return remote.length;
}

export type StartCheckRunOutcome =
  | { status: 'created'; checkRunId: number }
  | { status: 'already_reviewed'; checkRunId: number }
  | { status: 'permission_denied'; safeMessage: string }
  | { status: 'rejected_fork'; safeMessage: string }
  | { status: 'rejected'; safeMessage: string }
  | { status: 'aborted' }
  | { status: 'failed'; errorCode: string; safeMessage: string };

export class CheckRunPublisher {
  private readonly checksClient: GitHubChecksClient;
  private readonly config: CheckRunPublisherConfig;
  private readonly registry: OpenCheckRunRegistry;
  private readonly logger: PublisherLogger;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly maxAttempts: number;

  constructor(options: {
    checksClient: GitHubChecksClient;
    config: CheckRunPublisherConfig;
    registry: OpenCheckRunRegistry;
    logger?: PublisherLogger;
  }) {
    this.checksClient = options.checksClient;
    this.config = options.config;
    this.registry = options.registry;
    this.logger = options.logger ?? console;
    this.nowFn = options.config.nowFn ?? (() => Date.now());
    this.sleepFn = options.config.sleepFn ?? defaultSleep;
    this.randomFn = options.config.randomFn ?? Math.random;
    this.maxAttempts = Math.min(3, Math.max(1, options.config.maxAttempts ?? 3));
  }

  private async runWithSimpleRetry<T>(
    deadlineAt: number,
    signal: AbortSignal | undefined,
    op: (forceRefreshAuth: boolean, timeoutMs: number) => Promise<T>
  ): Promise<T> {
    let refreshedAuth = false;
    let attempt = 0;

    while (attempt < this.maxAttempts) {
      if (signal?.aborted) {
        const abortErr = new Error('Operation aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      attempt++;
      const remaining = deadlineAt - this.nowFn();
      if (remaining <= 0) {
        const timeoutErr = new Error('Check Run publishing budget exceeded');
        timeoutErr.name = 'AbortError';
        throw timeoutErr;
      }

      const timeoutMs = Math.min(this.config.requestTimeoutMs, remaining);
      try {
        return await op(refreshedAuth, timeoutMs);
      } catch (err) {
        const status = getHttpStatus(err);
        if (status === 401 && !refreshedAuth) {
          refreshedAuth = true;
          continue;
        }
        const retryable = isRetryableHttpFailure(err) || (!status && isAmbiguousTransportFailure(err));
        if (!retryable || attempt >= this.maxAttempts || signal?.aborted) {
          throw err;
        }
        const delayMs = parseGitHubRetryDelayMs(err, attempt, this.randomFn);
        if (delayMs >= deadlineAt - this.nowFn()) {
          throw err;
        }
        await this.sleepFn(delayMs);
      }
    }

    throw new Error('Exhausted Check Run retries');
  }

  async prepareAndStartCheckRun(params: {
    installationId: number;
    owner: string;
    repo: string;
    repoId: number | string;
    pullNumber: number;
    headSha: string;
    deliveryId: string;
    isFork: boolean;
    signal?: AbortSignal;
  }): Promise<StartCheckRunOutcome> {
    const deadlineAt = this.nowFn() + this.config.publishBudgetMs;
    const shortSha = sanitizeSingleLine(params.headSha.slice(0, 7), 16);
    const repoFullName = `${sanitizeSingleLine(params.owner, 100)}/${sanitizeSingleLine(params.repo, 100)}`;

    // 1. Inspect existing Check Runs for this SHA
    try {
      const existingRuns = await this.runWithSimpleRetry(
        deadlineAt,
        params.signal,
        (forceRefreshAuth, timeoutMs) =>
          this.checksClient.listCheckRunsForRef({
            installationId: params.installationId,
            owner: params.owner,
            repo: params.repo,
            ref: params.headSha,
            signal: params.signal,
            timeoutMs,
            forceRefreshAuth,
          })
      );

      const codeSageRuns = existingRuns.filter(
        (run) =>
          run.appId !== null &&
          String(run.appId) === String(this.config.appId) &&
          run.name === this.config.checkRunName
      );

      const completedRealReview = codeSageRuns.find(
        (run) =>
          run.status === 'completed' &&
          typeof run.title === 'string' &&
          run.title.startsWith(REVIEW_COMPLETE_TITLE_PREFIX)
      );

      if (completedRealReview) {
        this.logger.log(
          `ALREADY REVIEWED for ${shortSha} (repo=${repoFullName}, pr=#${params.pullNumber}, checkRunId=${completedRealReview.id})`
        );
        return { status: 'already_reviewed', checkRunId: completedRealReview.id };
      }

      // Close any untracked orphan in_progress/queued CodeSage runs
      const orphanRuns = codeSageRuns.filter(
        (run) => run.status === 'in_progress' || run.status === 'queued'
      );
      for (const orphan of orphanRuns) {
        try {
          await this.runWithSimpleRetry(
            deadlineAt,
            params.signal,
            (forceRefreshAuth, timeoutMs) =>
              this.checksClient.updateCheckRun({
                installationId: params.installationId,
                owner: params.owner,
                repo: params.repo,
                checkRunId: orphan.id,
                status: 'completed',
                conclusion: 'neutral',
                completedAt: new Date().toISOString(),
                output: {
                  title: PREVIOUS_INTERRUPTED_TITLE,
                  summary:
                    'A previous CodeSage review attempt for this commit did not finish and was closed before starting a fresh review.',
                },
                signal: params.signal,
                timeoutMs,
                forceRefreshAuth,
              })
          );
        } catch (err) {
          const classified = classifyGitHubError(err);
          this.logger.error(
            `Failed to close orphan Check Run id=${orphan.id} (repo=${repoFullName}, sha=${shortSha}): ${classified.safeMessage}`
          );
        }
      }
    } catch (err) {
      if (params.signal?.aborted) {
        return { status: 'aborted' };
      }
      const status = getHttpStatus(err);
      const classified = classifyGitHubError(err);
      if (status === 403) {
        this.logger.error(
          `CHECK_RUN_PERMISSION_DENIED (listForRef) repo=${repoFullName} sha=${shortSha} delivery=${sanitizeSingleLine(params.deliveryId, 80)}: ${classified.safeMessage}`
        );
        return { status: 'permission_denied', safeMessage: classified.safeMessage };
      }
      return {
        status: 'failed',
        errorCode: classified.errorCode,
        safeMessage: classified.safeMessage,
      };
    }

    // 2. Create fresh in_progress Check Run in the base repository
    const externalId = buildExternalId(params.repoId, params.pullNumber, params.headSha);
    try {
      const created = await this.runWithSimpleRetry(
        deadlineAt,
        params.signal,
        (forceRefreshAuth, timeoutMs) =>
          this.checksClient.createCheckRun({
            installationId: params.installationId,
            owner: params.owner,
            repo: params.repo,
            name: this.config.checkRunName,
            headSha: params.headSha,
            externalId,
            status: 'in_progress',
            output: {
              title: 'Review in progress',
              summary: 'CodeSage is analyzing pull request changes...',
            },
            signal: params.signal,
            timeoutMs,
            forceRefreshAuth,
          })
      );

      this.registry.register({
        checkRunId: created.id,
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        headSha: params.headSha,
        deliveryId: params.deliveryId,
      });

      return { status: 'created', checkRunId: created.id };
    } catch (err) {
      if (params.signal?.aborted) {
        return { status: 'aborted' };
      }
      const status = getHttpStatus(err);
      const classified = classifyGitHubError(err);

      if (status === 403) {
        this.logger.error(
          `CHECK_RUN_PERMISSION_DENIED (create) repo=${repoFullName} sha=${shortSha} delivery=${sanitizeSingleLine(params.deliveryId, 80)}: ${classified.safeMessage}`
        );
        return { status: 'permission_denied', safeMessage: classified.safeMessage };
      }

      if (status === 404 || status === 422) {
        if (params.isFork) {
          this.logger.error(
            `CHECK_RUN_REJECTED_FORK repo=${repoFullName} sha=${shortSha} status=${status} delivery=${sanitizeSingleLine(params.deliveryId, 80)}`
          );
          return { status: 'rejected_fork', safeMessage: classified.safeMessage };
        }
        this.logger.error(
          `CHECK_RUN_REJECTED repo=${repoFullName} sha=${shortSha} status=${status} delivery=${sanitizeSingleLine(params.deliveryId, 80)}`
        );
        return { status: 'rejected', safeMessage: classified.safeMessage };
      }

      return {
        status: 'failed',
        errorCode: classified.errorCode,
        safeMessage: classified.safeMessage,
      };
    }
  }

  async completeCheckRun(params: {
    checkRunId: number;
    installationId: number;
    owner: string;
    repo: string;
    deliveryId: string;
    output: CheckRunOutputPayload;
    reviewResult?: ReviewResult;
    outputContext?: BuildCheckOutputContext;
    signal?: AbortSignal;
  }): Promise<CheckPublishOutcome> {
    const deadlineAt = this.nowFn() + this.config.publishBudgetMs;
    const allAnnotations = params.output.annotations;
    let confirmedCount = 0;
    let partialReason: string | null = null;

    if (this.registry.isCompleted(params.checkRunId)) {
      return {
        status: 'interrupted',
        checkRunId: params.checkRunId,
        postedAnnotations: 0,
        totalAnnotations: allAnnotations.length,
      };
    }

    // 1. Send annotations in batches of <= 50 while keeping status in_progress
    if (allAnnotations.length > 0) {
      while (confirmedCount < allAnnotations.length) {
        if (this.registry.isCompleted(params.checkRunId)) {
          return {
            status: 'interrupted',
            checkRunId: params.checkRunId,
            postedAnnotations: confirmedCount,
            totalAnnotations: allAnnotations.length,
          };
        }
        if (params.signal?.aborted) {
          partialReason = 'Review was cancelled or aborted before publishing all annotations.';
          break;
        }
        if (this.nowFn() >= deadlineAt) {
          partialReason = 'Check Run publishing time budget expired.';
          break;
        }

        const nextBatch = allAnnotations.slice(
          confirmedCount,
          confirmedCount + ANNOTATION_BATCH_SIZE
        );

        let batchSent = false;
        let attempt = 0;
        let refreshedAuth = false;

        while (attempt < this.maxAttempts && !batchSent) {
          attempt++;
          const remaining = deadlineAt - this.nowFn();
          if (remaining <= 0) {
            partialReason = 'Check Run publishing time budget expired.';
            break;
          }
          const timeoutMs = Math.min(this.config.requestTimeoutMs, remaining);

          try {
            await this.checksClient.updateCheckRun({
              installationId: params.installationId,
              owner: params.owner,
              repo: params.repo,
              checkRunId: params.checkRunId,
              status: 'in_progress',
              output: {
                title: params.output.title,
                summary: params.output.summary,
                annotations: nextBatch,
              },
              signal: params.signal,
              timeoutMs,
              forceRefreshAuth: refreshedAuth,
            });
            confirmedCount += nextBatch.length;
            batchSent = true;
          } catch (err) {
            if (this.registry.isCompleted(params.checkRunId)) {
              return {
                status: 'interrupted',
                checkRunId: params.checkRunId,
                postedAnnotations: confirmedCount,
                totalAnnotations: allAnnotations.length,
              };
            }
            if (params.signal?.aborted) {
              partialReason = 'Review aborted during annotation publishing.';
              break;
            }
            const status = getHttpStatus(err);
            if (status === 401 && !refreshedAuth) {
              refreshedAuth = true;
              continue;
            }

            if (isRetryableHttpFailure(err)) {
              if (attempt >= this.maxAttempts) {
                partialReason = `Annotation batch failed after ${attempt} attempts (HTTP ${status}).`;
                break;
              }
              const delayMs = parseGitHubRetryDelayMs(err, attempt, this.randomFn);
              if (delayMs >= deadlineAt - this.nowFn()) {
                partialReason = 'Check Run publishing budget exceeded before retry.';
                break;
              }
              await this.sleepFn(delayMs);
              continue;
            }

            if (isAmbiguousTransportFailure(err)) {
              // Outcome unknown: list annotations and reconcile exact ordered prefix before resuming
              try {
                const remote = await this.checksClient.listCheckRunAnnotations({
                  installationId: params.installationId,
                  owner: params.owner,
                  repo: params.repo,
                  checkRunId: params.checkRunId,
                  signal: params.signal,
                  timeoutMs: Math.min(this.config.requestTimeoutMs, Math.max(1, deadlineAt - this.nowFn())),
                });

                const reconciled = reconcileAnnotationPrefix(
                  remote,
                  allAnnotations,
                  confirmedCount
                );
                if (reconciled === null) {
                  partialReason =
                    'Ambiguous annotation update could not be safely reconciled against GitHub.';
                  break;
                }
                confirmedCount = reconciled;
                batchSent = true;
                break;
              } catch {
                partialReason =
                  'Ambiguous annotation update failed and annotation listing could not verify state.';
                break;
              }
            }

            // Non-retryable 4xx (e.g. 422 invalid annotation line)
            const classified = classifyGitHubError(err);
            partialReason = classified.safeMessage;
            break;
          }
        }

        if (partialReason !== null) {
          break;
        }
      }
    }

    // 2. Claim single-winner completion ownership before sending final update WITHOUT annotations
    const completionClaim = this.registry.claimCompletion(params.checkRunId);
    if (completionClaim === 'already_completed') {
      return {
        status: 'interrupted',
        checkRunId: params.checkRunId,
        postedAnnotations: confirmedCount,
        totalAnnotations: allAnnotations.length,
      };
    }

    let finalOutput = params.output;
    if (partialReason !== null) {
      this.logger.error(
        `CHECK_ANNOTATIONS_PARTIAL checkRunId=${params.checkRunId} posted=${confirmedCount}/${allAnnotations.length} delivery=${sanitizeSingleLine(params.deliveryId, 80)}: ${sanitizeSingleLine(partialReason, 200)}`
      );
      if (params.reviewResult && params.outputContext) {
        finalOutput = buildPartialPublishingCheckOutput(
          params.output,
          params.reviewResult,
          {
            ...params.outputContext,
            partialPublishing: {
              posted: confirmedCount,
              total: allAnnotations.length,
              reason: partialReason,
            },
          }
        );
      } else {
        finalOutput = {
          ...params.output,
          conclusion: 'neutral',
          summary: `${params.output.summary}\n\n**Partial annotation publishing notice:** Posted ${confirmedCount} of ${allAnnotations.length} annotations (${sanitizeSingleLine(partialReason, 200)}).`,
        };
      }
    }

    const completionDeadline = Math.max(deadlineAt, this.nowFn() + this.config.requestTimeoutMs);
    try {
      await this.runWithSimpleRetry(
        completionDeadline,
        params.signal,
        (forceRefreshAuth, timeoutMs) =>
          this.checksClient.updateCheckRun({
            installationId: params.installationId,
            owner: params.owner,
            repo: params.repo,
            checkRunId: params.checkRunId,
            status: 'completed',
            conclusion: finalOutput.conclusion,
            completedAt: new Date().toISOString(),
            output: {
              title: finalOutput.title,
              summary: finalOutput.summary,
              ...(finalOutput.text ? { text: finalOutput.text } : {}),
            },
            signal: params.signal,
            timeoutMs,
            forceRefreshAuth,
          })
      );

      this.registry.unregister(params.checkRunId);
      return {
        status: partialReason !== null ? 'partial' : 'published',
        checkRunId: params.checkRunId,
        postedAnnotations: confirmedCount,
        totalAnnotations: allAnnotations.length,
        ...(partialReason ? { safeMessage: partialReason } : {}),
      };
    } catch (err) {
      const classified = classifyGitHubError(err);
      this.logger.error(
        `CHECK_RUN_COMPLETE_FAILED checkRunId=${params.checkRunId} delivery=${sanitizeSingleLine(params.deliveryId, 80)}: ${classified.safeMessage}`
      );
      this.registry.unregister(params.checkRunId);
      return {
        status: 'failed',
        checkRunId: params.checkRunId,
        postedAnnotations: confirmedCount,
        totalAnnotations: allAnnotations.length,
        errorCode: classified.errorCode,
        safeMessage: classified.safeMessage,
      };
    }
  }

  async publishBestEffortOverloadedRun(params: {
    installationId: number;
    owner: string;
    repo: string;
    repoId: number | string;
    pullNumber: number;
    headSha: string;
    deliveryId: string;
  }): Promise<void> {
    const out = buildSkippedBusyCheckOutput();
    try {
      await this.checksClient.createCheckRun({
        installationId: params.installationId,
        owner: params.owner,
        repo: params.repo,
        name: this.config.checkRunName,
        headSha: params.headSha,
        externalId: buildExternalId(params.repoId, params.pullNumber, params.headSha),
        status: 'completed',
        conclusion: out.conclusion,
        completedAt: new Date().toISOString(),
        output: {
          title: out.title,
          summary: out.summary,
        },
        timeoutMs: this.config.requestTimeoutMs,
      });
    } catch (err) {
      const classified = classifyGitHubError(err);
      this.logger.error(
        `Best-effort overloaded Check Run failed (delivery=${sanitizeSingleLine(params.deliveryId, 80)}): ${classified.safeMessage}`
      );
    }
  }

  async completeOpenRunsOnShutdown(reason: string): Promise<void> {
    const openRuns = this.registry.claimAllOpen();
    if (openRuns.length === 0) {
      return;
    }

    const interruptedOut = buildInterruptedCheckOutput(reason);
    await Promise.allSettled(
      openRuns.map(async (entry) => {
        try {
          await this.checksClient.updateCheckRun({
            installationId: entry.installationId,
            owner: entry.owner,
            repo: entry.repo,
            checkRunId: entry.checkRunId,
            status: 'completed',
            conclusion: interruptedOut.conclusion,
            completedAt: new Date().toISOString(),
            output: {
              title: interruptedOut.title,
              summary: interruptedOut.summary,
            },
            timeoutMs: Math.min(5000, this.config.requestTimeoutMs),
          });
          this.registry.unregister(entry.checkRunId);
        } catch (err) {
          const classified = classifyGitHubError(err);
          this.logger.error(
            `CHECK_RUN_COMPLETE_FAILED on shutdown checkRunId=${entry.checkRunId} delivery=${sanitizeSingleLine(entry.deliveryId, 80)}: ${classified.safeMessage}`
          );
          this.registry.unregister(entry.checkRunId);
        }
      })
    );
  }
}
