import { planReviewBatches, prepareFilesForReview } from '../diff/fileFilter';
import {
  AgentExecutionReport,
  AgentId,
  Confidence,
  ReviewErrorCode,
  ReviewFinding,
  ReviewInput,
  ReviewResult,
  ReviewUsage,
  Severity,
  SkippedFile,
} from '../types';
import { getSpecialistAgents, SpecialistAgentDefinition } from './agents';
import {
  BaseExecutionConfig,
  classifyGroqError,
  createDefaultGroqClient,
  defaultSleep,
  DistributedTokenBudget,
  executeBatchWithRetry,
  GroqCompletionClient,
  splitBatchOnContextLimit,
} from './baseReviewer';
import {
  AgentPlannedWork,
  planAgentBudgetAllocation,
  ReviewBudgetTracker,
} from './budgetPlanner';
import {
  createGlobalModelLimiter,
  ModelConcurrencyLimiter,
} from './concurrencyLimiter';
import { routeFilesForAgent } from './fileRouter';
import { aggregateReviewFindings } from './aggregator';

export type {
  GroqCompletionClient,
  GroqCompletionParams,
  GroqCompletionResponse,
} from './baseReviewer';
export {
  buildScopedSystemPrompt,
  buildUserDiffPrompt,
  classifyGroqError,
  createDefaultGroqClient,
} from './baseReviewer';

export interface ReviewAgentConfig extends BaseExecutionConfig {
  maxFilesPerReview: number;
  maxCharsPerPatch: number;
  maxTotalCharsPerReview: number;
  maxUserPromptCharsPerRequest?: number;
  maxFilesPerRequest?: number;
  maxRequestsPerReview?: number;
  maxConcurrentModelCalls?: number;
  maxReviewTokenBudget?: number;
  maxReviewCostUsd?: number;
  modelInputCostPer1MTokens?: number;
  modelOutputCostPer1MTokens?: number;
  agentIds?: AgentId[];
}

const SEVERITY_PRIORITY: Record<Severity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

const CONFIDENCE_PRIORITY: Record<Confidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

function normalizeFindingKeyText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function compareFindingStrength(a: ReviewFinding, b: ReviewFinding): number {
  const sevDiff = SEVERITY_PRIORITY[a.severity] - SEVERITY_PRIORITY[b.severity];
  if (sevDiff !== 0) return sevDiff;
  return CONFIDENCE_PRIORITY[a.confidence] - CONFIDENCE_PRIORITY[b.confidence];
}

/**
 * Deterministic multi-agent consolidation wrapper preserving Phase 3 compatibility.
 */
export function mergeAgentFindings(
  findings: ReviewFinding[],
  isUnanchored: boolean
): ReviewFinding[] {
  const aggregated = aggregateReviewFindings({
    anchored: isUnanchored ? [] : findings,
    unanchored: isUnanchored ? findings : [],
  });
  return isUnanchored ? aggregated.unanchored : aggregated.findings;
}

/**
 * Compatibility helper retained for existing single-list deduplication call sites.
 */
export function deduplicateFindings(
  findings: ReviewFinding[],
  isUnanchored: boolean
): ReviewFinding[] {
  return mergeAgentFindings(findings, isUnanchored);
}

interface AgentPlanEntry {
  agent: SpecialistAgentDefinition;
  work: AgentPlannedWork;
  routedBatchPlan: ReturnType<typeof planReviewBatches>;
}

interface SingleAgentExecutionResult {
  report: AgentExecutionReport;
  anchored: ReviewFinding[];
  unanchored: ReviewFinding[];
  completedFiles: Set<string>;
  truncatedFiles: Set<string>;
  failedFiles: Map<string, string>;
  fatalError?: { errorCode: ReviewErrorCode; safeMessage: string };
  aborted?: boolean;
  budgetSkipped?: boolean;
}

async function runSingleSpecialistAgent(params: {
  entry: AgentPlanEntry;
  config: ReviewAgentConfig;
  client: GroqCompletionClient;
  limiter: ModelConcurrencyLimiter;
  budgetTracker: ReviewBudgetTracker;
  accountBudget?: DistributedTokenBudget;
  estimatedTokens: number;
  deadlineAt: number;
  maxAttempts: number;
  nowFn: () => number;
  sleepFn: (ms: number) => Promise<void>;
  randomFn: () => number;
  signal?: AbortSignal;
  onActiveObserved?: (activeCount: number) => void;
}): Promise<SingleAgentExecutionResult> {
  const { entry, config, client, limiter, budgetTracker, accountBudget, estimatedTokens, deadlineAt, maxAttempts, nowFn, sleepFn, randomFn, signal, onActiveObserved } =
    params;

  const pendingBatches = [...entry.routedBatchPlan.batches];
  const completedChunksByFile = new Map<string, number>();
  const failedChunksByFile = new Map<string, string>();
  const rawAnchored: ReviewFinding[] = [];
  const rawUnanchored: ReviewFinding[] = [];

  let batchesExecuted = 0;
  let totalAttempted = 0;
  let dynamicSplitsUsed = 0;
  const maxDynamicSplits = 6;
  let hitBudgetMidRun = false;
  let lastBatchError: { errorCode: ReviewErrorCode; safeMessage: string } | null = null;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let hasUsage = false;

  try {
    while (pendingBatches.length > 0) {
      const batch = pendingBatches.shift()!;
      totalAttempted++;

      const outcome = await executeBatchWithRetry({
        batch,
        systemPrompt: entry.agent.systemPrompt,
        agentId: entry.agent.id,
        promptVersion: entry.agent.promptVersion,
        config,
        client,
        limiter,
        budgetTracker,
        accountBudget,
        deadlineAt,
        maxAttempts,
        nowFn,
        sleepFn,
        randomFn,
        signal,
        onActiveObserved,
      });

      if (outcome.ok) {
        batchesExecuted++;
        rawAnchored.push(...outcome.anchored);
        rawUnanchored.push(...outcome.unanchored);
        for (const file of batch.files) {
          completedChunksByFile.set(
            file.filename,
            (completedChunksByFile.get(file.filename) ?? 0) + 1
          );
        }
        if (outcome.usage) {
          hasUsage = true;
          promptTokens += outcome.usage.promptTokens;
          completionTokens += outcome.usage.completionTokens;
          totalTokens += outcome.usage.totalTokens;
        }
        continue;
      }

      if (outcome.kind === 'aborted') {
        return {
          report: {
            agentId: entry.agent.id,
            promptVersion: entry.agent.promptVersion,
            status: 'aborted',
            filesRouted: entry.work.filesRouted,
            batchesExecuted,
            batchesPlanned: Math.max(entry.work.batches.length, totalAttempted),
            findingsCount: 0,
            estimatedTokens,
            errorCode: outcome.errorCode,
            safeMessage: outcome.safeMessage,
          },
          anchored: [],
          unanchored: [],
          completedFiles: new Set(),
          truncatedFiles: new Set(),
          failedFiles: new Map(),
          aborted: true,
        };
      }

      if (outcome.kind === 'fatal') {
        return {
          report: {
            agentId: entry.agent.id,
            promptVersion: entry.agent.promptVersion,
            status: 'failed',
            filesRouted: entry.work.filesRouted,
            batchesExecuted,
            batchesPlanned: Math.max(entry.work.batches.length, totalAttempted),
            findingsCount: 0,
            estimatedTokens,
            errorCode: outcome.errorCode,
            safeMessage: outcome.safeMessage,
          },
          anchored: [],
          unanchored: [],
          completedFiles: new Set(),
          truncatedFiles: new Set(),
          failedFiles: new Map(),
          fatalError: { errorCode: outcome.errorCode, safeMessage: outcome.safeMessage },
        };
      }

      if (outcome.kind === 'reduce_context' && dynamicSplitsUsed < maxDynamicSplits) {
        const split = splitBatchOnContextLimit(batch);
        if (split) {
          dynamicSplitsUsed++;
          pendingBatches.unshift(split.halves[0], split.halves[1]);
          continue;
        }
      }

      if (outcome.kind === 'budget_exceeded') {
        hitBudgetMidRun = true;
        lastBatchError = { errorCode: outcome.errorCode, safeMessage: outcome.safeMessage };
        // Only record per-file failures here when earlier batches of this agent already succeeded;
        // if batchesExecuted === 0, the agent becomes 'budget_skipped' and its files are reported once below.
        if (batchesExecuted > 0) {
          for (const file of batch.files) {
            failedChunksByFile.set(file.filename, outcome.safeMessage);
          }
          for (const rem of pendingBatches) {
            for (const file of rem.files) {
              failedChunksByFile.set(file.filename, outcome.safeMessage);
            }
          }
        }
        break;
      }

      lastBatchError = { errorCode: outcome.errorCode, safeMessage: outcome.safeMessage };
      for (const file of batch.files) {
        failedChunksByFile.set(
          file.filename,
          `batch failed (${outcome.errorCode}): ${outcome.safeMessage}`
        );
      }

      if (batchesExecuted === 0 || outcome.errorCode === 'TIMEOUT') {
        for (const rem of pendingBatches) {
          for (const file of rem.files) {
            failedChunksByFile.set(
              file.filename,
              `batch skipped after ${outcome.errorCode}: ${outcome.safeMessage}`
            );
          }
        }
        break;
      }
    }
  } finally {
    budgetTracker.releaseUnusedReserve(entry.agent.id);
  }

  const completedFiles = new Set<string>(completedChunksByFile.keys());
  const truncatedFiles = new Set<string>();
  const failedFiles = new Map<string, string>();

  for (const s of entry.routedBatchPlan.skippedFiles) {
    if (s.stage === 'limit' && s.reason.startsWith('remaining chunks skipped')) {
      truncatedFiles.add(s.filename);
    }
  }

  for (const [fname, reason] of failedChunksByFile.entries()) {
    if (completedFiles.has(fname)) {
      truncatedFiles.add(fname);
    } else {
      failedFiles.set(fname, reason);
    }
  }

  const usageObj = hasUsage
    ? { promptTokens, completionTokens, totalTokens }
    : undefined;

  if (batchesExecuted === 0) {
    return {
      report: {
        agentId: entry.agent.id,
        promptVersion: entry.agent.promptVersion,
        status: hitBudgetMidRun ? 'budget_skipped' : 'failed',
        filesRouted: entry.work.filesRouted,
        batchesExecuted: 0,
        batchesPlanned: Math.max(entry.work.batches.length, totalAttempted),
        findingsCount: 0,
        estimatedTokens,
        ...(usageObj ? { usage: usageObj } : {}),
        ...(lastBatchError
          ? { errorCode: lastBatchError.errorCode, safeMessage: lastBatchError.safeMessage }
          : {}),
      },
      anchored: [],
      unanchored: [],
      completedFiles: new Set(),
      truncatedFiles: new Set(),
      failedFiles,
      budgetSkipped: hitBudgetMidRun,
    };
  }

  return {
    report: {
      agentId: entry.agent.id,
      promptVersion: entry.agent.promptVersion,
      status: 'succeeded',
      filesRouted: entry.work.filesRouted,
      batchesExecuted,
      batchesPlanned: Math.max(entry.work.batches.length, totalAttempted),
      findingsCount: rawAnchored.length + rawUnanchored.length,
      estimatedTokens,
      ...(usageObj ? { usage: usageObj } : {}),
      ...(hitBudgetMidRun && lastBatchError
        ? { errorCode: lastBatchError.errorCode, safeMessage: lastBatchError.safeMessage }
        : {}),
    },
    anchored: rawAnchored,
    unanchored: rawUnanchored,
    completedFiles,
    truncatedFiles,
    failedFiles,
    budgetSkipped: hitBudgetMidRun,
  };
}

export interface PreloadedAgentResult {
  report: AgentExecutionReport;
  anchored: ReviewFinding[];
  unanchored: ReviewFinding[];
}

export async function runPullRequestReview(
  input: ReviewInput,
  options: {
    headSha: string;
    config: ReviewAgentConfig;
    client: GroqCompletionClient;
    hitFileListingCap?: boolean;
    signal?: AbortSignal;
    modelLimiter?: ModelConcurrencyLimiter;
    accountBudget?: DistributedTokenBudget;
    preloadedAgentResults?: Partial<Record<AgentId, PreloadedAgentResult>>;
  }
): Promise<ReviewResult> {
  const nowFn = options.config.nowFn ?? (() => Date.now());
  const sleepFn = options.config.sleepFn ?? defaultSleep;
  const randomFn = options.config.randomFn ?? Math.random;
  const maxAttempts = Math.min(3, Math.max(1, options.config.maxAttempts ?? 3));
  const deadlineAt = nowFn() + options.config.reviewDeadlineMs;

  if (options.signal?.aborted) {
    return {
      status: 'failed',
      errorCode: 'TIMEOUT',
      safeMessage: 'Review aborted before inference due to supersede or shutdown.',
    };
  }

  const maxUserPromptChars = Math.max(800, options.config.maxUserPromptCharsPerRequest ?? 10000);
  const maxCharsPerChunk = Math.max(
    500,
    Math.min(options.config.maxCharsPerPatch, maxUserPromptChars - 360)
  );
  const maxFilesPerRequest = Math.max(1, options.config.maxFilesPerRequest ?? 6);
  const maxRequestsPerReview = Math.max(1, options.config.maxRequestsPerReview ?? 12);

  // Baseline global file accounting preserves all Phase 1 policy/parsing/limit rules.
  const globalBaselinePlan = prepareFilesForReview(input.files, {
    maxFiles: options.config.maxFilesPerReview,
    maxCharsPerPatch: options.config.maxCharsPerPatch,
    maxTotalChars: Number.MAX_SAFE_INTEGER,
    hitFileListingCap: options.hitFileListingCap,
  });

  const policyOrParseSkipped: SkippedFile[] = globalBaselinePlan.skippedFiles.filter(
    (s) => s.stage === 'policy' || s.stage === 'unparseable'
  );
  const globalLimitSkipped: SkippedFile[] = globalBaselinePlan.skippedFiles.filter(
    (s) => s.stage === 'limit'
  );

  const globalSkippedNames = new Set(globalBaselinePlan.skippedFiles.map((s) => s.filename));
  const eligibleReviewFiles = input.files.filter((f) => !globalSkippedNames.has(f.filename));

  const specialists = getSpecialistAgents(options.config.agentIds);

  // Route eligible files per agent and build each agent's safe batch plan.
  const plannedEntries: AgentPlanEntry[] = specialists.map((agent) => {
    const routed = routeFilesForAgent(agent.id, eligibleReviewFiles);
    const routedBatchPlan = planReviewBatches(routed, {
      maxFilesPerReview: options.config.maxFilesPerReview,
      maxCharsPerChunk,
      maxUserPromptCharsPerRequest: maxUserPromptChars,
      maxFilesPerRequest,
      maxRequestsPerReview,
      hitFileListingCap: options.hitFileListingCap,
    });
    return {
      agent,
      routedBatchPlan,
      work: {
        agentId: agent.id,
        promptVersion: agent.promptVersion,
        systemPromptChars: agent.systemPrompt.length,
        filesRouted: routed.length,
        batches: routedBatchPlan.batches,
      },
    };
  });

  const tokenCap = Math.max(1, options.config.maxReviewTokenBudget ?? 24000);
  const costCapUsd = options.config.maxReviewCostUsd;
  const pricing = {
    inputPer1MTokens: options.config.modelInputCostPer1MTokens ?? 0.15,
    outputPer1MTokens: options.config.modelOutputCostPer1MTokens ?? 0.6,
  };

  const agentsToBudget = plannedEntries
    .filter((entry) => {
      const preloaded = options.preloadedAgentResults?.[entry.agent.id];
      return !(
        preloaded &&
        preloaded.report.status === 'succeeded' &&
        preloaded.report.promptVersion === entry.agent.promptVersion
      );
    })
    .map((e) => e.work);

  const budgetAllocation = planAgentBudgetAllocation({
    plannedAgents: agentsToBudget,
    tokenCap,
    costCapUsd,
    maxModelOutputTokens: options.config.maxModelOutputTokens,
    pricing,
  });

  const limiter =
    options.modelLimiter ??
    createGlobalModelLimiter(options.config.maxConcurrentModelCalls ?? 2, {
      nowFn,
      sleepFn,
      logger: options.config.logger,
    });
  const budgetTracker = new ReviewBudgetTracker({
    tokenCap,
    costCapUsd,
    pricing,
    reservedByAgent: budgetAllocation.reservedTokensByAgent,
  });

  const reportsById = new Map<AgentId, AgentExecutionReport>();
  const agentResults = new Map<AgentId, SingleAgentExecutionResult>();
  const dispatchQueue: AgentPlanEntry[] = [];

  for (const entry of plannedEntries) {
    const preloaded = options.preloadedAgentResults?.[entry.agent.id];
    if (
      preloaded &&
      preloaded.report.status === 'succeeded' &&
      preloaded.report.promptVersion === entry.agent.promptVersion
    ) {
      const completedSet = new Set<string>();
      for (const batch of entry.work.batches) {
        for (const file of batch.files) {
          completedSet.add(file.filename);
        }
      }
      reportsById.set(entry.agent.id, preloaded.report);
      agentResults.set(entry.agent.id, {
        report: preloaded.report,
        anchored: preloaded.anchored,
        unanchored: preloaded.unanchored,
        completedFiles: completedSet,
        truncatedFiles: new Set<string>(),
        failedFiles: new Map<string, string>(),
        budgetSkipped: false,
      });
      continue;
    }

    const estTokens = budgetAllocation.estimatedTokensByAgent.get(entry.agent.id) ?? 0;
    if (entry.work.batches.length === 0) {
      reportsById.set(entry.agent.id, {
        agentId: entry.agent.id,
        promptVersion: entry.agent.promptVersion,
        status: 'not_applicable',
        filesRouted: entry.work.filesRouted,
        batchesExecuted: 0,
        batchesPlanned: 0,
        findingsCount: 0,
        estimatedTokens: 0,
      });
      continue;
    }

    if (!budgetAllocation.authorizedAgents.has(entry.agent.id)) {
      reportsById.set(entry.agent.id, {
        agentId: entry.agent.id,
        promptVersion: entry.agent.promptVersion,
        status: 'budget_skipped',
        filesRouted: entry.work.filesRouted,
        batchesExecuted: 0,
        batchesPlanned: entry.work.batches.length,
        findingsCount: 0,
        estimatedTokens: estTokens,
      });
      continue;
    }

    dispatchQueue.push(entry);
  }

  // If zero agents had batches (e.g. only policy-excluded, preloaded, or unparseable files), return without calling Groq.
  if (
    dispatchQueue.length === 0 &&
    budgetAllocation.skippedAgents.length === 0 &&
    agentResults.size === 0
  ) {
    const orderedReports = specialists.map((a) => reportsById.get(a.id)!);
    return {
      status: 'success',
      headSha: options.headSha,
      findings: [],
      unanchored: [],
      skippedFiles: globalBaselinePlan.skippedFiles,
      coverage: {
        ...globalBaselinePlan.coverage,
        batchesExecuted: 0,
        batchesPlanned: 0,
        agentsSkippedByBudget: 0,
        agentsFailed: 0,
      },
      model: options.config.model,
      agentReports: orderedReports,
      budget: {
        tokenCap,
        estimatedTokensBeforeDispatch: budgetAllocation.totalEstimatedTokensBeforeDispatch,
        tokensConsumed: 0,
        ...(costCapUsd !== undefined ? { costCapUsd } : {}),
        estimatedCostUsd: 0,
        agentsSkippedByBudget: [],
      },
    };
  }

  let fatalAbort: { errorCode: ReviewErrorCode; safeMessage: string } | null = null;
  let wasAborted = false;
  let maxConcurrentObserved = 0;
  const recordActiveObserved = (count: number) => {
    if (count > maxConcurrentObserved) {
      maxConcurrentObserved = count;
    }
  };
  let nextQueueIdx = 0;
  const workerCount = Math.min(limiter.getMaxConcurrent(), Math.max(1, dispatchQueue.length));

  const runWorker = async () => {
    while (nextQueueIdx < dispatchQueue.length) {
      if (options.signal?.aborted || fatalAbort) {
        break;
      }
      const idx = nextQueueIdx++;
      if (idx >= dispatchQueue.length) {
        break;
      }
      const entry = dispatchQueue[idx];
      const estTokens = budgetAllocation.estimatedTokensByAgent.get(entry.agent.id) ?? 0;

      const res = await runSingleSpecialistAgent({
        entry,
        config: options.config,
        client: options.client,
        limiter,
        budgetTracker,
        accountBudget: options.accountBudget,
        estimatedTokens: estTokens,
        deadlineAt,
        maxAttempts,
        nowFn,
        sleepFn,
        randomFn,
        signal: options.signal,
        onActiveObserved: recordActiveObserved,
      });

      agentResults.set(entry.agent.id, res);
      reportsById.set(entry.agent.id, res.report);

      if (res.aborted) {
        wasAborted = true;
        break;
      }
      if (res.fatalError && !fatalAbort) {
        fatalAbort = res.fatalError;
        break;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  if (wasAborted || options.signal?.aborted) {
    return {
      status: 'failed',
      errorCode: 'TIMEOUT',
      safeMessage: 'Review aborted due to supersede or shutdown.',
    };
  }

  if (fatalAbort) {
    const abortErr: { errorCode: ReviewErrorCode; safeMessage: string } = fatalAbort;
    return {
      status: 'failed',
      errorCode: abortErr.errorCode,
      safeMessage: abortErr.safeMessage,
    };
  }

  const orderedReports = specialists.map((a) => reportsById.get(a.id)!);
  const succeededReports = orderedReports.filter((r) => r.status === 'succeeded');
  const failedReports = orderedReports.filter((r) => r.status === 'failed');
  const budgetSkippedReports = orderedReports.filter((r) => r.status === 'budget_skipped');

  // Failure rule: if every dispatched agent failed, never treat the run as zero findings.
  if (succeededReports.length === 0 && failedReports.length > 0) {
    const firstFail = failedReports[0];
    return {
      status: 'failed',
      errorCode: firstFail.errorCode ?? 'PROVIDER_ERROR',
      safeMessage: firstFail.safeMessage ?? 'All specialist review agents failed.',
    };
  }

  // Merge findings and aggregate file coverage/usage across agents.
  const allAnchored: ReviewFinding[] = [];
  const allUnanchored: ReviewFinding[] = [];
  const reviewedFilesAcrossAgents = new Set<string>();
  const truncatedFilesAcrossAgents = new Set<string>();
  const extraSkippedFiles: SkippedFile[] = [...policyOrParseSkipped, ...globalLimitSkipped];
  const seenExtraSkipKey = new Set<string>(
    extraSkippedFiles.map((s) => `${s.filename}::${s.stage}::${s.reason}`)
  );

  let totalBatchesExecuted = 0;
  let totalBatchesPlanned = 0;
  let usagePromptTokens = 0;
  let usageCompletionTokens = 0;
  let usageTotalTokens = 0;
  let hasReportedUsage = false;

  for (const entry of plannedEntries) {
    totalBatchesPlanned += entry.work.batches.length;
  }

  for (const res of agentResults.values()) {
    allAnchored.push(...res.anchored);
    allUnanchored.push(...res.unanchored);
    totalBatchesExecuted += res.report.batchesExecuted;
    if (res.report.usage) {
      hasReportedUsage = true;
      usagePromptTokens += res.report.usage.promptTokens;
      usageCompletionTokens += res.report.usage.completionTokens;
      usageTotalTokens += res.report.usage.totalTokens;
    }
    for (const f of res.completedFiles) {
      reviewedFilesAcrossAgents.add(f);
    }
    for (const f of res.truncatedFiles) {
      truncatedFilesAcrossAgents.add(f);
    }
    for (const [fname, reason] of res.failedFiles.entries()) {
      const key = `${fname}::limit::[${res.report.agentId}] ${reason}`;
      if (!seenExtraSkipKey.has(key)) {
        seenExtraSkipKey.add(key);
        extraSkippedFiles.push({
          filename: fname,
          stage: 'limit',
          reason: `[${res.report.agentId}] ${reason}`,
        });
      }
    }
  }

  for (const skippedReport of budgetSkippedReports) {
    const entry = plannedEntries.find((e) => e.agent.id === skippedReport.agentId);
    if (!entry) continue;
    for (const batch of entry.work.batches) {
      for (const file of batch.files) {
        const key = `${file.filename}::limit::skipped for agent ${skippedReport.agentId} due to review token/cost budget`;
        if (!seenExtraSkipKey.has(key)) {
          seenExtraSkipKey.add(key);
          extraSkippedFiles.push({
            filename: file.filename,
            stage: 'limit',
            reason: `skipped for agent ${skippedReport.agentId} due to review token/cost budget`,
          });
        }
      }
    }
  }

  // Reconcile global file counts accurately against eligible files.
  let filesSkippedByLimits = globalLimitSkipped.length;
  for (const file of eligibleReviewFiles) {
    if (!reviewedFilesAcrossAgents.has(file.filename)) {
      filesSkippedByLimits++;
    }
  }
  const filesReviewed = reviewedFilesAcrossAgents.size;
  const filesTruncated = truncatedFilesAcrossAgents.size;
  const agentsSkippedByBudgetIds = budgetSkippedReports.map((r) => r.agentId);

  const reasons = [...globalBaselinePlan.coverage.reasons];
  if (agentsSkippedByBudgetIds.length > 0) {
    reasons.push(
      `${agentsSkippedByBudgetIds.length} agent(s) skipped due to token/cost budget (${agentsSkippedByBudgetIds.join(', ')})`
    );
  }
  if (failedReports.length > 0) {
    reasons.push(
      `${failedReports.length} specialist agent(s) failed (${failedReports.map((r) => r.agentId).join(', ')})`
    );
  }
  if (filesTruncated > 0 && !reasons.some((r) => r.includes('partially reviewed'))) {
    reasons.push(`${filesTruncated} file(s) had partial chunk coverage`);
  }

  const hitFileListingCap = Boolean(options.hitFileListingCap);
  const isPartial =
    hitFileListingCap ||
    filesSkippedByLimits > 0 ||
    filesTruncated > 0 ||
    globalBaselinePlan.coverage.unparseableFiles > 0 ||
    agentsSkippedByBudgetIds.length > 0 ||
    failedReports.length > 0;

  const budgetSummary = budgetTracker.getSummary();
  const aggregated = aggregateReviewFindings({
    anchored: allAnchored,
    unanchored: allUnanchored,
    reviewFiles: input.files,
  });

  return {
    status: 'success',
    headSha: options.headSha,
    findings: aggregated.findings,
    unanchored: aggregated.unanchored,
    skippedFiles: extraSkippedFiles,
    coverage: {
      status: isPartial ? 'PARTIAL' : 'FULL',
      filesReceived: input.files.length,
      filesReviewed,
      filesExcludedByPolicy: globalBaselinePlan.coverage.filesExcludedByPolicy,
      filesSkippedByLimits,
      filesTruncated,
      unparseableFiles: globalBaselinePlan.coverage.unparseableFiles,
      hitFileListingCap,
      batchesExecuted: totalBatchesExecuted,
      batchesPlanned: totalBatchesPlanned,
      agentsSkippedByBudget: agentsSkippedByBudgetIds.length,
      agentsFailed: failedReports.length,
      reasons,
    },
    model: options.config.model,
    ...(hasReportedUsage
      ? {
          usage: {
            promptTokens: usagePromptTokens,
            completionTokens: usageCompletionTokens,
            totalTokens: usageTotalTokens,
          },
        }
      : {}),
    agentReports: orderedReports,
    budget: {
      tokenCap,
      estimatedTokensBeforeDispatch: budgetAllocation.totalEstimatedTokensBeforeDispatch,
      tokensConsumed: budgetSummary.totalTokens,
      ...(costCapUsd !== undefined ? { costCapUsd } : {}),
      estimatedCostUsd: budgetSummary.estimatedCostUsd,
      agentsSkippedByBudget: agentsSkippedByBudgetIds,
      maxConcurrentModelCallsObserved: maxConcurrentObserved,
      maxConcurrentModelCallsLimit: limiter.getMaxConcurrent(),
    },
    aggregation: aggregated.metadata,
  };
}
