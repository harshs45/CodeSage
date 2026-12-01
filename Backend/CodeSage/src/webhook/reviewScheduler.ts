import { sanitizeSingleLine } from '../sanitizer';

export interface ScheduledReviewContext {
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

/**
 * In-process concurrency cap, bounded FIFO wait list, and latest-SHA supersede tracker.
 * Not durable across process restarts/redeploys (Phase 1 only; no BullMQ/Redis).
 */
export class InProcessReviewScheduler {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly logger: SchedulerLogger;

  private activeCount = 0;
  private shuttingDown = false;
  private readonly waitQueue: ReviewJobDescriptor[] = [];
  private readonly latestShaByPr = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(options: {
    maxConcurrent: number;
    maxQueued: number;
    logger?: SchedulerLogger;
  }) {
    this.maxConcurrent = options.maxConcurrent;
    this.maxQueued = options.maxQueued;
    this.logger = options.logger ?? console;
  }

  enqueue(job: ReviewJobDescriptor): 'started' | 'queued' | 'overloaded' | 'shutting_down' {
    if (this.shuttingDown) {
      this.logger.log(
        `REVIEW SKIPPED: shutting down (delivery=${sanitizeSingleLine(job.deliveryId, 80)}, pr=${sanitizeSingleLine(job.prKey, 150)})`
      );
      job.onAbandoned('shutdown');
      return 'shutting_down';
    }

    if (this.activeCount < this.maxConcurrent) {
      this.latestShaByPr.set(job.prKey, job.headSha);
      this.startJob(job);
      return 'started';
    }

    // If an older unstarted job for the same PR is waiting in the queue, supersede it in-place
    // so rapid pushes do not waste queue capacity or cause the newest commit to be dropped.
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
    const ctx: ScheduledReviewContext = {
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
        const safeMsg = err instanceof Error ? sanitizeSingleLine(err.message, 300) : 'Unknown error';
        this.logger.error(
          `Unhandled background review error (delivery=${sanitizeSingleLine(job.deliveryId, 80)}): ${safeMsg}`
        );
      } finally {
        this.activeCount--;
        this.inFlight.delete(job.deliveryId);
        this.pumpQueue();
      }
    })();

    this.inFlight.set(job.deliveryId, runPromise);
  }

  private pumpQueue(): void {
    if (this.shuttingDown) {
      return;
    }
    while (this.activeCount < this.maxConcurrent && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      if (!next) {
        break;
      }
      const latest = this.latestShaByPr.get(next.prKey);
      if (latest && latest !== next.headSha) {
        this.logger.log(
          `SUPERSEDED: skipping queued review for ${sanitizeSingleLine(next.prKey, 150)} sha=${sanitizeSingleLine(next.headSha, 40)} (newer sha=${sanitizeSingleLine(latest, 40)}, delivery=${sanitizeSingleLine(next.deliveryId, 80)})`
        );
        next.onSupersededBeforeStart(latest);
        continue;
      }
      this.startJob(next);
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

    if (this.inFlight.size === 0) {
      this.logger.log('Shutdown complete: no in-flight reviews.');
      return;
    }

    const activePromises = Array.from(this.inFlight.values());
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), graceMs);
    });

    const outcome = await Promise.race([
      Promise.allSettled(activePromises).then(() => 'drained' as const),
      timeoutPromise,
    ]);

    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }

    if (outcome === 'timeout' && this.inFlight.size > 0) {
      for (const deliveryId of this.inFlight.keys()) {
        this.logger.error(
          `ABANDONED IN-FLIGHT REVIEW on shutdown timeout: delivery=${sanitizeSingleLine(deliveryId, 80)}`
        );
      }
    } else {
      this.logger.log('Shutdown complete: all in-flight reviews finished.');
    }
  }
}
