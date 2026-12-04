import { sanitizeSingleLine } from '../sanitizer';

export interface ScheduledReviewContext {
  signal: AbortSignal;
  isSuperseded: () => boolean;
  getLatestSha: () => string | undefined;
}

export interface ReviewJobDescriptor {
  deliveryId: string;
  prKey: string;
  headSha: string;
  run: (ctx: ScheduledReviewContext) => Promise<void>;
  onSupersededBeforeStart: (latestSha: string) => void;
  onOverloaded: () => void;
  onAbandoned: (reason: string) => void;
}

export interface SchedulerLogger {
  log: (message: string) => void;
  error: (message: string) => void;
}

interface ActiveJobEntry {
  deliveryId: string;
  headSha: string;
  controller: AbortController;
  promise: Promise<void>;
}

/**
 * In-process concurrency cap, bounded FIFO wait list, per-PR serialization,
 * active supersede abort, and latest-SHA tracking.
 * Not durable across process restarts/redeploys (no BullMQ/Redis).
 */
export class InProcessReviewScheduler {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly logger: SchedulerLogger;
  private readonly onBeforeShutdownCompletion?: () => Promise<void>;

  private activeCount = 0;
  private shuttingDown = false;
  private readonly waitQueue: ReviewJobDescriptor[] = [];
  private readonly latestShaByPr = new Map<string, string>();
  private readonly activeByPr = new Map<string, ActiveJobEntry>();
  private readonly inFlight = new Map<string, ActiveJobEntry>();

  constructor(options: {
    maxConcurrent: number;
    maxQueued: number;
    logger?: SchedulerLogger;
    onBeforeShutdownCompletion?: () => Promise<void>;
  }) {
    this.maxConcurrent = options.maxConcurrent;
    this.maxQueued = options.maxQueued;
    this.logger = options.logger ?? console;
    this.onBeforeShutdownCompletion = options.onBeforeShutdownCompletion;
  }

  enqueue(job: ReviewJobDescriptor): 'started' | 'queued' | 'overloaded' | 'shutting_down' {
    if (this.shuttingDown) {
      this.logger.log(
        `REVIEW SKIPPED: shutting down (delivery=${sanitizeSingleLine(job.deliveryId, 80)}, pr=${sanitizeSingleLine(job.prKey, 150)})`
      );
      job.onAbandoned('shutdown');
      return 'shutting_down';
    }

    // If an older review for this PR is actively executing with a different SHA, abort it immediately
    // and serialize the newer SHA behind it in the wait queue so two reviews for one PR never overlap.
    const runningSamePr = this.activeByPr.get(job.prKey);
    if (runningSamePr && runningSamePr.headSha !== job.headSha) {
      this.latestShaByPr.set(job.prKey, job.headSha);
      this.logger.log(
        `SUPERSEDED: aborting active review for ${sanitizeSingleLine(job.prKey, 150)} sha=${sanitizeSingleLine(runningSamePr.headSha, 40)} (newer sha=${sanitizeSingleLine(job.headSha, 40)})`
      );
      runningSamePr.controller.abort();
    }

    const canStartImmediately = !runningSamePr && this.activeCount < this.maxConcurrent;
    if (canStartImmediately) {
      this.latestShaByPr.set(job.prKey, job.headSha);
      this.startJob(job);
      return 'started';
    }

    // Supersede any older unstarted job for the same PR already waiting in the queue.
    const existingQueuedIdx = this.waitQueue.findIndex((queued) => queued.prKey === job.prKey);
    if (existingQueuedIdx !== -1) {
      const displaced = this.waitQueue[existingQueuedIdx];
      this.latestShaByPr.set(job.prKey, job.headSha);
      this.logger.log(
        `SUPERSEDED: replacing queued review for ${sanitizeSingleLine(displaced.prKey, 150)} sha=${sanitizeSingleLine(displaced.headSha, 40)} (newer sha=${sanitizeSingleLine(job.headSha, 40)}, delivery=${sanitizeSingleLine(displaced.deliveryId, 80)})`
      );
      displaced.onSupersededBeforeStart(job.headSha);
      this.waitQueue[existingQueuedIdx] = job;
      return 'queued';
    }

    if (this.waitQueue.length >= this.maxQueued) {
      this.logger.log(
        `REVIEW SKIPPED: overloaded (delivery=${sanitizeSingleLine(job.deliveryId, 80)}, pr=${sanitizeSingleLine(job.prKey, 150)}, sha=${sanitizeSingleLine(job.headSha, 40)})`
      );
      job.onOverloaded();
      return 'overloaded';
    }

    this.latestShaByPr.set(job.prKey, job.headSha);
    this.waitQueue.push(job);
    return 'queued';
  }

  private startJob(job: ReviewJobDescriptor): void {
    const latest = this.latestShaByPr.get(job.prKey);
    if (latest && latest !== job.headSha) {
      this.logger.log(
        `SUPERSEDED: skipping unstarted review for ${sanitizeSingleLine(job.prKey, 150)} sha=${sanitizeSingleLine(job.headSha, 40)} (newer sha=${sanitizeSingleLine(latest, 40)}, delivery=${sanitizeSingleLine(job.deliveryId, 80)})`
      );
      job.onSupersededBeforeStart(latest);
      this.pumpQueue();
      return;
    }

    this.activeCount++;
    const controller = new AbortController();
    const ctx: ScheduledReviewContext = {
      signal: controller.signal,
      isSuperseded: () => {
        const current = this.latestShaByPr.get(job.prKey);
        return current !== undefined && current !== job.headSha;
      },
      getLatestSha: () => this.latestShaByPr.get(job.prKey),
    };

    const runPromise = (async () => {
      try {
        await job.run(ctx);
      } catch (err) {
        const safeMsg =
          err instanceof Error ? sanitizeSingleLine(err.message, 300) : 'Unknown error';
        this.logger.error(
          `Unhandled background review error (delivery=${sanitizeSingleLine(job.deliveryId, 80)}): ${safeMsg}`
        );
      } finally {
        this.activeCount--;
        this.inFlight.delete(job.deliveryId);
        const activeEntry = this.activeByPr.get(job.prKey);
        if (activeEntry?.deliveryId === job.deliveryId) {
          this.activeByPr.delete(job.prKey);
        }
        this.pumpQueue();
      }
    })();

    const entry: ActiveJobEntry = {
      deliveryId: job.deliveryId,
      headSha: job.headSha,
      controller,
      promise: runPromise,
    };
    this.activeByPr.set(job.prKey, entry);
    this.inFlight.set(job.deliveryId, entry);
  }

  private pumpQueue(): void {
    if (this.shuttingDown) {
      return;
    }

    let idx = 0;
    while (this.activeCount < this.maxConcurrent && idx < this.waitQueue.length) {
      const candidate = this.waitQueue[idx];
      const latest = this.latestShaByPr.get(candidate.prKey);
      if (latest && latest !== candidate.headSha) {
        this.waitQueue.splice(idx, 1);
        this.logger.log(
          `SUPERSEDED: skipping queued review for ${sanitizeSingleLine(candidate.prKey, 150)} sha=${sanitizeSingleLine(candidate.headSha, 40)} (newer sha=${sanitizeSingleLine(latest, 40)}, delivery=${sanitizeSingleLine(candidate.deliveryId, 80)})`
        );
        candidate.onSupersededBeforeStart(latest);
        continue;
      }

      if (this.activeByPr.has(candidate.prKey)) {
        // Wait for active job on this same PR to finish exiting before starting the queued one.
        idx++;
        continue;
      }

      this.waitQueue.splice(idx, 1);
      this.startJob(candidate);
    }
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  getQueuedCount(): number {
    return this.waitQueue.length;
  }

  async shutdown(graceMs: number): Promise<void> {
    this.shuttingDown = true;
    this.logger.log(
      `Shutdown started: stopping new reviews (active=${this.activeCount}, queued=${this.waitQueue.length}).`
    );

    while (this.waitQueue.length > 0) {
      const queued = this.waitQueue.shift();
      if (queued) {
        this.logger.log(
          `ABANDONED QUEUED REVIEW on shutdown: delivery=${sanitizeSingleLine(queued.deliveryId, 80)}, pr=${sanitizeSingleLine(queued.prKey, 150)}`
        );
        queued.onAbandoned('shutdown_before_start');
      }
    }

    if (this.inFlight.size > 0) {
      const waitGraceMs = Math.max(10, Math.floor(graceMs * 0.55));
      const abortWaitMs = Math.max(10, Math.floor(graceMs * 0.2));

      const waitOutcome = await this.waitForInFlight(waitGraceMs);
      if (waitOutcome === 'timeout' && this.inFlight.size > 0) {
        this.logger.log(
          `Shutdown grace elapsed: aborting ${this.inFlight.size} remaining in-flight review(s).`
        );
        for (const entry of this.inFlight.values()) {
          entry.controller.abort();
        }
        await this.waitForInFlight(abortWaitMs);
      }
    }

    if (this.onBeforeShutdownCompletion) {
      await this.onBeforeShutdownCompletion();
    }

    if (this.inFlight.size > 0) {
      for (const deliveryId of this.inFlight.keys()) {
        this.logger.error(
          `ABANDONED IN-FLIGHT REVIEW on shutdown timeout: delivery=${sanitizeSingleLine(deliveryId, 80)}`
        );
      }
    } else {
      this.logger.log('Shutdown complete: all in-flight reviews finished.');
    }
  }

  private async waitForInFlight(maxWaitMs: number): Promise<'drained' | 'timeout'> {
    if (this.inFlight.size === 0) {
      return 'drained';
    }
    const activePromises = Array.from(this.inFlight.values()).map((e) => e.promise);
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), maxWaitMs);
    });

    const outcome = await Promise.race([
      Promise.allSettled(activePromises).then(() => 'drained' as const),
      timeoutPromise,
    ]);

    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    return outcome;
  }
}
