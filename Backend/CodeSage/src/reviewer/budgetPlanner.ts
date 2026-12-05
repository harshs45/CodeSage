import { PlannedReviewBatch } from '../diff/fileFilter';
import { AgentId } from '../types';
import { BatchChargeTracker, buildUserDiffPrompt, CallReservation } from './baseReviewer';

export const DEFAULT_EXPECTED_COMPLETION_TOKENS_PER_BATCH = 1024;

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
  reservedTokensByAgent: Map<AgentId, number>;
  totalEstimatedTokensBeforeDispatch: number;
  estimatedCostBeforeDispatchUsd: number;
}

interface InFlightCommitment {
  id: number;
  agentId?: AgentId;
  committedPromptTokens: number;
  committedCompletionTokens: number;
  fromReserve: number;
  committedCostUsd: number;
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
  const expectedCompletionPerBatch = Math.min(
    maxModelOutputTokens,
    DEFAULT_EXPECTED_COMPLETION_TOKENS_PER_BATCH
  );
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
 * fit cleanly within the per-review budget caps, producing per-agent reservations.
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
  const reservedTokensByAgent = new Map<AgentId, number>();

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
      reservedTokensByAgent.set(work.agentId, est.totalTokens);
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
    reservedTokensByAgent,
    totalEstimatedTokensBeforeDispatch,
    estimatedCostBeforeDispatchUsd,
  };
}

/**
 * Enforces strict global token and cost limits across concurrent workers using
 * atomic in-flight commitments paired with per-agent reservations and dynamically
 * computed shared headroom (always preserving every pending agent's reservation).
 */
export class ReviewBudgetTracker implements BatchChargeTracker {
  private readonly tokenCap: number;
  private readonly costCapUsd?: number;
  private readonly pricing: ModelPricing;
  private readonly remainingReserveByAgent = new Map<AgentId, number>();
  private readonly releasedAgents = new Set<AgentId>();
  private readonly hasReservations: boolean;
  private readonly inFlightCommitments = new Map<number, InFlightCommitment>();

  private nextCommitmentId = 1;
  private committedTokensInFlight = 0;
  private committedCostInFlightUsd = 0;
  private promptTokensUsed = 0;
  private completionTokensUsed = 0;
  private totalTokensUsed = 0;
  private totalCostUsd = 0;

  constructor(options: {
    tokenCap: number;
    costCapUsd?: number;
    pricing: ModelPricing;
    reservedByAgent?: ReadonlyMap<AgentId, number>;
  }) {
    this.tokenCap = Math.max(1, options.tokenCap);
    this.costCapUsd = options.costCapUsd;
    this.pricing = options.pricing;

    let reservedTotal = 0;
    if (options.reservedByAgent && options.reservedByAgent.size > 0) {
      this.hasReservations = true;
      for (const [id, amt] of options.reservedByAgent.entries()) {
        const clamped = Math.max(0, Math.min(amt, this.tokenCap - reservedTotal));
        if (clamped > 0) {
          this.remainingReserveByAgent.set(id, clamped);
          reservedTotal += clamped;
        }
      }
    } else {
      this.hasReservations = false;
    }
  }

  private getTotalPendingReserves(): number {
    let total = 0;
    for (const val of this.remainingReserveByAgent.values()) {
      total += val;
    }
    return total;
  }

  private getGlobalRemainingTokens(): number {
    return Math.max(0, this.tokenCap - this.totalTokensUsed - this.committedTokensInFlight);
  }

  /**
   * Unreserved headroom always equals global remaining capacity minus all pending
   * per-agent reservations, ensuring overruns or releases never invent artificial headroom.
   */
  getRemainingHeadroom(): number {
    return Math.max(0, this.getGlobalRemainingTokens() - this.getTotalPendingReserves());
  }

  getCommittedInFlightTokens(): number {
    return this.committedTokensInFlight;
  }

  getCommittedInFlightCostUsd(): number {
    return this.committedCostInFlightUsd;
  }

  canAffordCall(
    agentId: AgentId | undefined,
    estimatedPromptTokens: number,
    estimatedCompletionTokens: number
  ): boolean {
    const p = Math.max(0, estimatedPromptTokens);
    const c = Math.max(0, estimatedCompletionTokens);
    const need = p + c;

    const globalRemaining = this.getGlobalRemainingTokens();
    if (need > globalRemaining) {
      return false;
    }

    if (this.costCapUsd !== undefined) {
      const projectedCost =
        this.totalCostUsd +
        this.committedCostInFlightUsd +
        estimateUsdCost(p, c, this.pricing);
      if (projectedCost > this.costCapUsd) {
        return false;
      }
    }

    if (agentId !== undefined && this.hasReservations) {
      const agentReserve = this.remainingReserveByAgent.get(agentId) ?? 0;
      const availableToAgent = Math.min(agentReserve + this.getRemainingHeadroom(), globalRemaining);
      if (need > availableToAgent) {
        return false;
      }
    }

    return true;
  }

  /**
   * Atomically reserves worst-case prompt + completion tokens and output USD cost up to
   * desiredCompletionTokens, bounding completion tokens if remaining capacity/cost is tighter
   * (down to minCompletionTokens) so concurrent calls cannot exceed global token or cost caps.
   */
  tryReserveBoundedCall(
    agentId: AgentId | undefined,
    estimatedPromptTokens: number,
    desiredCompletionTokens: number,
    minCompletionTokens: number
  ): CallReservation | null {
    const p = Math.max(0, Math.ceil(estimatedPromptTokens));
    const desired = Math.max(0, Math.floor(desiredCompletionTokens));
    const minComp = Math.max(0, Math.min(desired, Math.floor(minCompletionTokens)));

    const globalRemaining = this.getGlobalRemainingTokens();
    let tokenAllowance = globalRemaining;
    if (agentId !== undefined && this.hasReservations) {
      const agentReserve = this.remainingReserveByAgent.get(agentId) ?? 0;
      tokenAllowance = Math.min(globalRemaining, agentReserve + this.getRemainingHeadroom());
    }
    const maxByTokens = tokenAllowance - p;
    if (maxByTokens < minComp) {
      return null;
    }

    let maxByCost = desired;
    if (this.costCapUsd !== undefined) {
      const remainingCostUsd = this.costCapUsd - this.totalCostUsd - this.committedCostInFlightUsd;
      const inputCostUsd = estimateUsdCost(p, 0, this.pricing);
      if (inputCostUsd > remainingCostUsd + 1e-15) {
        return null;
      }
      if (this.pricing.outputPer1MTokens > 0) {
        const availableOutputUsd = Math.max(0, remainingCostUsd - inputCostUsd);
        maxByCost = Math.floor(
          ((availableOutputUsd + 1e-15) / this.pricing.outputPer1MTokens) * 1_000_000
        );
        while (
          maxByCost > 0 &&
          this.totalCostUsd +
            this.committedCostInFlightUsd +
            estimateUsdCost(p, maxByCost, this.pricing) >
            this.costCapUsd
        ) {
          maxByCost--;
        }
      } else {
        maxByCost = inputCostUsd <= remainingCostUsd ? desired : -1;
      }
      if (maxByCost < minComp) {
        return null;
      }
    }

    const committedCompletionTokens = Math.min(desired, maxByTokens, maxByCost);
    if (committedCompletionTokens < minComp) {
      return null;
    }

    const commitmentId = this.tryReserveCall(agentId, p, committedCompletionTokens);
    if (commitmentId === null) {
      return null;
    }

    return {
      commitmentId,
      committedPromptTokens: p,
      committedCompletionTokens,
      committedCostUsd: estimateUsdCost(p, committedCompletionTokens, this.pricing),
    };
  }

  /**
   * Atomically verifies budget limits and commits an in-flight token/cost allowance
   * before dispatching an HTTP call so concurrent workers cannot oversubscribe the budget.
   */
  tryReserveCall(
    agentId: AgentId | undefined,
    estimatedPromptTokens: number,
    estimatedCompletionTokens: number
  ): number | null {
    const p = Math.max(0, estimatedPromptTokens);
    const c = Math.max(0, estimatedCompletionTokens);
    if (!this.canAffordCall(agentId, p, c)) {
      return null;
    }

    const need = p + c;
    const cost = estimateUsdCost(p, c, this.pricing);
    let fromReserve = 0;

    if (agentId !== undefined && this.hasReservations) {
      const ownReserve = this.remainingReserveByAgent.get(agentId) ?? 0;
      fromReserve = Math.min(ownReserve, need);
      this.remainingReserveByAgent.set(agentId, ownReserve - fromReserve);
    }

    const id = this.nextCommitmentId++;
    this.inFlightCommitments.set(id, {
      id,
      agentId,
      committedPromptTokens: p,
      committedCompletionTokens: c,
      fromReserve,
      committedCostUsd: cost,
    });
    this.committedTokensInFlight += need;
    this.committedCostInFlightUsd += cost;
    return id;
  }

  /**
   * Replaces an active in-flight commitment with actual token/cost consumption once
   * the request completes (or records prompt cost if a non-429 remote request failed).
   */
  settleCommitment(
    commitmentId: number,
    actualPromptTokens: number,
    actualCompletionTokens: number
  ): void {
    const commitment = this.inFlightCommitments.get(commitmentId);
    if (!commitment) {
      return;
    }
    this.inFlightCommitments.delete(commitmentId);
    this.committedTokensInFlight = Math.max(
      0,
      this.committedTokensInFlight -
        (commitment.committedPromptTokens + commitment.committedCompletionTokens)
    );
    this.committedCostInFlightUsd = Math.max(
      0,
      this.committedCostInFlightUsd - commitment.committedCostUsd
    );

    const p = Math.max(0, actualPromptTokens);
    const c = Math.max(0, actualCompletionTokens);
    const used = p + c;
    this.promptTokensUsed += p;
    this.completionTokensUsed += c;
    this.totalTokensUsed += used;
    this.totalCostUsd += estimateUsdCost(p, c, this.pricing);

    if (
      commitment.agentId !== undefined &&
      this.hasReservations &&
      !this.releasedAgents.has(commitment.agentId)
    ) {
      // Refund any portion of this agent's committed reserve that went unspent on this call.
      const unspentFromReserve = Math.max(0, commitment.fromReserve - used);
      if (unspentFromReserve > 0) {
        const current = this.remainingReserveByAgent.get(commitment.agentId) ?? 0;
        this.remainingReserveByAgent.set(commitment.agentId, current + unspentFromReserve);
      }
    }
  }

  /**
   * Cancels an in-flight commitment without charging any tokens or cost (used when
   * aborted before dispatch or rejected by Groq gateway with HTTP 429).
   */
  cancelCommitment(commitmentId: number): void {
    const commitment = this.inFlightCommitments.get(commitmentId);
    if (!commitment) {
      return;
    }
    this.inFlightCommitments.delete(commitmentId);
    this.committedTokensInFlight = Math.max(
      0,
      this.committedTokensInFlight -
        (commitment.committedPromptTokens + commitment.committedCompletionTokens)
    );
    this.committedCostInFlightUsd = Math.max(
      0,
      this.committedCostInFlightUsd - commitment.committedCostUsd
    );

    if (
      commitment.agentId !== undefined &&
      this.hasReservations &&
      !this.releasedAgents.has(commitment.agentId) &&
      commitment.fromReserve > 0
    ) {
      const current = this.remainingReserveByAgent.get(commitment.agentId) ?? 0;
      this.remainingReserveByAgent.set(commitment.agentId, current + commitment.fromReserve);
    }
  }

  recordAttempt(
    agentId: AgentId | undefined,
    promptTokens: number,
    completionTokens: number
  ): void {
    const p = Math.max(0, promptTokens);
    const c = Math.max(0, completionTokens);
    const used = p + c;

    this.promptTokensUsed += p;
    this.completionTokensUsed += c;
    this.totalTokensUsed += used;
    this.totalCostUsd += estimateUsdCost(p, c, this.pricing);

    if (agentId !== undefined && this.hasReservations && !this.releasedAgents.has(agentId)) {
      const ownReserve = this.remainingReserveByAgent.get(agentId) ?? 0;
      const fromOwn = Math.min(ownReserve, used);
      this.remainingReserveByAgent.set(agentId, ownReserve - fromOwn);
    }
  }

  /**
   * Releases any unspent reservation for a finished agent back into shared headroom.
   */
  releaseUnusedReserve(agentId: AgentId): number {
    this.releasedAgents.add(agentId);
    const unused = this.remainingReserveByAgent.get(agentId) ?? 0;
    this.remainingReserveByAgent.delete(agentId);
    return unused;
  }

  getAgentRemainingReserve(agentId: AgentId): number {
    return this.remainingReserveByAgent.get(agentId) ?? 0;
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
