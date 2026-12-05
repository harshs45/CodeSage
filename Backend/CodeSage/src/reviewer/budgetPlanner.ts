import { PlannedReviewBatch } from '../diff/fileFilter';
import { AgentId } from '../types';
import { BatchChargeTracker, buildUserDiffPrompt } from './baseReviewer';

export interface ModelPricing {
  inputPer1MTokens: number;
  outputPer1MTokens: number;
}

export interface AgentPlannedWork {
  agentId: AgentId;
  promptVersion: string;
  systemPromptChars: number;
  filesRouted: number;
  batches: PlannedReviewBatch[];
}

export interface BudgetPlanOutcome {
  authorizedAgents: Set<AgentId>;
  skippedAgents: AgentId[];
  estimatedTokensByAgent: Map<AgentId, number>;
  totalEstimatedTokensBeforeDispatch: number;
  estimatedCostBeforeDispatchUsd: number;
}

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

export function estimateUsdCost(
  promptTokens: number,
  completionTokens: number,
  pricing: ModelPricing
): number {
  const inputUsd = (Math.max(0, promptTokens) / 1_000_000) * Math.max(0, pricing.inputPer1MTokens);
  const outputUsd = (Math.max(0, completionTokens) / 1_000_000) * Math.max(0, pricing.outputPer1MTokens);
  return inputUsd + outputUsd;
}

export function estimateAgentWorkTokens(
  work: AgentPlannedWork,
  maxModelOutputTokens: number
): { promptTokens: number; expectedCompletionTokens: number; totalTokens: number } {
  const expectedCompletionPerBatch = Math.min(maxModelOutputTokens, 512);
  let promptTokens = 0;
  let expectedCompletionTokens = 0;

  for (const batch of work.batches) {
    const userPromptLen = buildUserDiffPrompt(batch.files).length;
    promptTokens += estimateTokensFromChars(work.systemPromptChars + userPromptLen);
    expectedCompletionTokens += expectedCompletionPerBatch;
  }

  return {
    promptTokens,
    expectedCompletionTokens,
    totalTokens: promptTokens + expectedCompletionTokens,
  };
}

/**
 * Estimates total token/cost demand before dispatch and determines which prioritized agents
 * fit cleanly within the per-review budget caps.
 */
export function planAgentBudgetAllocation(params: {
  plannedAgents: AgentPlannedWork[];
  tokenCap: number;
  costCapUsd?: number;
  maxModelOutputTokens: number;
  pricing: ModelPricing;
}): BudgetPlanOutcome {
  const authorizedAgents = new Set<AgentId>();
  const skippedAgents: AgentId[] = [];
  const estimatedTokensByAgent = new Map<AgentId, number>();

  let totalEstimatedTokensBeforeDispatch = 0;
  let estimatedCostBeforeDispatchUsd = 0;
  let reservedTokens = 0;
  let reservedCostUsd = 0;

  for (const work of params.plannedAgents) {
    if (work.batches.length === 0) {
      estimatedTokensByAgent.set(work.agentId, 0);
      continue;
    }

    const est = estimateAgentWorkTokens(work, params.maxModelOutputTokens);
    const estCost = estimateUsdCost(est.promptTokens, est.expectedCompletionTokens, params.pricing);

    estimatedTokensByAgent.set(work.agentId, est.totalTokens);
    totalEstimatedTokensBeforeDispatch += est.totalTokens;
    estimatedCostBeforeDispatchUsd += estCost;

    const fitsTokens = reservedTokens + est.totalTokens <= params.tokenCap;
    const fitsCost =
      params.costCapUsd === undefined || reservedCostUsd + estCost <= params.costCapUsd;

    if (fitsTokens && fitsCost) {
      authorizedAgents.add(work.agentId);
      reservedTokens += est.totalTokens;
      reservedCostUsd += estCost;
    } else {
      skippedAgents.push(work.agentId);
    }
  }

  return {
    authorizedAgents,
    skippedAgents,
    estimatedTokensByAgent,
    totalEstimatedTokensBeforeDispatch,
    estimatedCostBeforeDispatchUsd,
  };
}

export class ReviewBudgetTracker implements BatchChargeTracker {
  private readonly tokenCap: number;
  private readonly costCapUsd?: number;
  private readonly pricing: ModelPricing;
  private promptTokensUsed = 0;
  private completionTokensUsed = 0;
  private totalTokensUsed = 0;
  private totalCostUsd = 0;

  constructor(options: { tokenCap: number; costCapUsd?: number; pricing: ModelPricing }) {
    this.tokenCap = Math.max(1, options.tokenCap);
    this.costCapUsd = options.costCapUsd;
    this.pricing = options.pricing;
  }

  canAffordCall(estimatedPromptTokens: number, estimatedCompletionTokens: number): boolean {
    const projectedTokens =
      this.totalTokensUsed + estimatedPromptTokens + estimatedCompletionTokens;
    if (projectedTokens > this.tokenCap) {
      return false;
    }
    if (this.costCapUsd !== undefined) {
      const projectedCost =
        this.totalCostUsd +
        estimateUsdCost(estimatedPromptTokens, estimatedCompletionTokens, this.pricing);
      if (projectedCost > this.costCapUsd) {
        return false;
      }
    }
    return true;
  }

  recordAttempt(promptTokens: number, completionTokens: number): void {
    const p = Math.max(0, promptTokens);
    const c = Math.max(0, completionTokens);
    this.promptTokensUsed += p;
    this.completionTokensUsed += c;
    this.totalTokensUsed += p + c;
    this.totalCostUsd += estimateUsdCost(p, c, this.pricing);
  }

  getSummary(): {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
  } {
    return {
      promptTokens: this.promptTokensUsed,
      completionTokens: this.completionTokensUsed,
      totalTokens: this.totalTokensUsed,
      estimatedCostUsd: Number(this.totalCostUsd.toFixed(6)),
    };
  }
}
