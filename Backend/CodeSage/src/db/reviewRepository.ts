import crypto from 'node:crypto';
import { Pool, PoolClient } from 'pg';
import { sanitizeMultiLine, sanitizeSingleLine } from '../sanitizer';
import {
  AgentExecutionReport,
  AgentId,
  CheckRunConclusion,
  Confidence,
  FindingCategory,
  FindingSourceAttribution,
  ReviewFinding,
  ReviewResult,
  Severity,
} from '../types';
import { withDatabaseTransaction } from './pool';

export class TenantIsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantIsolationError';
  }
}

export interface PersistedPreloadedAgent {
  report: AgentExecutionReport;
  anchored: ReviewFinding[];
  unanchored: ReviewFinding[];
}

export interface ReviewRunStartInput {
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  pullRequestNumber: number;
  headSha: string;
  bullmqJobId: string;
  deliveryId: string;
  correlationId?: string;
  model: string;
}

export interface ReviewRunStartRecord {
  reviewRunId: string;
  status: string;
  checkRunId?: number;
  succeededAgents: Partial<Record<AgentId, PersistedPreloadedAgent>>;
}

export interface PersistReviewBeforePublishInput {
  installationId: number;
  reviewRunId: string;
  reviewResult: Extract<ReviewResult, { status: 'success' }>;
  summaryMarkdown?: string;
}

export interface MarkReviewPublishedInput {
  installationId: number;
  reviewRunId: string;
  checkRunId?: number;
  conclusion: CheckRunConclusion;
}

export interface MarkReviewTerminalInput {
  installationId: number;
  reviewRunId: string;
  status: 'failed' | 'superseded' | 'interrupted' | 'closed_pr' | 'expired';
  conclusion?: CheckRunConclusion;
  checkRunId?: number;
  errorCode?: string;
  safeErrorMessage?: string;
}

export interface PersistedReviewRunRow {
  id: string;
  installationId: number;
  repositoryId: number;
  prNumber: number;
  headSha: string;
  bullmqJobId: string;
  deliveryId: string;
  status: string;
  coverageStatus: string | null;
  conclusion: string | null;
  model: string;
  checkRunId: number | null;
  filesReceived: number;
  filesReviewed: number;
  totalTokens: number;
  filteredFindingsCount: number;
  revalidatedUnanchoredCount: number;
  conflictFindingsCount: number;
  findingsPersistedAt: Date | null;
  checkRunCompletedAt: Date | null;
  completedAt: Date | null;
}

export interface PersistedAgentRunRow {
  id: string;
  agentId: AgentId;
  promptVersion: string;
  model: string;
  status: string;
  attemptCount: number;
  findingsCount: number;
  totalTokens: number;
  errorCode: string | null;
  safeMessage: string | null;
}

export interface PersistedConsolidatedFindingRow {
  id: string;
  sortOrder: number;
  isAnchored: boolean;
  filename: string;
  line: number | null;
  severity: Severity;
  category: FindingCategory;
  confidence: Confidence;
  primaryAgentId: AgentId;
  supportingAgents: AgentId[];
  agreementCount: number;
  hasConflict: boolean;
  conflictNote: string | null;
  message: string;
  suggestion: string;
  sources: FindingSourceAttribution[];
}

export interface DashboardOverviewSummary {
  totalReviewRuns: number;
  completedReviews: number;
  failedReviews: number;
  inProgressReviews: number;
  totalFindings: number;
  severityCounts: {
    critical: number;
    high: number;
    medium: number;
    low: number;
    info: number;
  };
}

export interface DashboardDailyReviewCount {
  date: string;
  count: number;
}

export interface DashboardSpecialistCount {
  agentId: AgentId;
  count: number;
}

export interface DashboardRecentReviewItem {
  reviewRunId: string;
  repository: string;
  prNumber: number;
  headSha: string;
  status: string;
  coverageStatus: string | null;
  conclusion: string | null;
  findingsCount: number;
  timestamp: string;
}

export interface DashboardOverviewData {
  summary: DashboardOverviewSummary;
  dailyReviews: DashboardDailyReviewCount[];
  findingsBySpecialist: DashboardSpecialistCount[];
  recentActivity: DashboardRecentReviewItem[];
}

export type PullRequestReviewStatusFilter =
  | 'all'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'superseded'
  | 'interrupted'
  | 'closed_pr'
  | 'expired';

export type PullRequestCoverageFilter = 'all' | 'FULL' | 'PARTIAL';
export type PullRequestSortBy = 'recent' | 'findings' | 'pr_number';
export type PullRequestSortOrder = 'asc' | 'desc';

export interface ListPullRequestReviewsOptions {
  installationId?: number;
  page?: number;
  pageSize?: number;
  q?: string;
  status?: PullRequestReviewStatusFilter;
  coverage?: PullRequestCoverageFilter;
  sortBy?: PullRequestSortBy;
  sortOrder?: PullRequestSortOrder;
}

export interface PullRequestReviewSeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  info: number;
}

export interface PullRequestReviewListItem {
  reviewRunId: string;
  repository: string;
  owner: string;
  repoName: string;
  prNumber: number;
  prState: string;
  headSha: string;
  status: string;
  coverageStatus: string | null;
  conclusion: string | null;
  model: string;
  filesReceived: number;
  filesReviewed: number;
  totalTokens: number;
  findingsCount: number;
  anchoredCount: number;
  unanchoredCount: number;
  severityCounts: PullRequestReviewSeverityCounts;
  startedAt: string;
  completedAt: string | null;
  updatedAt: string;
}

export interface ListPullRequestReviewsResult {
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  items: PullRequestReviewListItem[];
}

export interface PullRequestReviewDetailAgentRun {
  agentId: AgentId;
  promptVersion: string;
  model: string;
  status: string;
  attemptCount: number;
  findingsCount: number;
  totalTokens: number;
  errorCode: string | null;
  safeMessage: string | null;
}

export interface PullRequestReviewDetailResult {
  review: {
    reviewRunId: string;
    repository: string;
    owner: string;
    repoName: string;
    prNumber: number;
    prState: string;
    headSha: string;
    status: string;
    coverageStatus: string | null;
    conclusion: string | null;
    model: string;
    checkRunId: number | null;
    filesReceived: number;
    filesReviewed: number;
    filesExcludedByPolicy: number;
    filesSkippedByLimits: number;
    filesTruncated: number;
    unparseableFiles: number;
    hitFileListingCap: boolean;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimatedCostUsd: number;
    filteredFindingsCount: number;
    revalidatedUnanchoredCount: number;
    conflictFindingsCount: number;
    findingsCount: number;
    anchoredCount: number;
    unanchoredCount: number;
    severityCounts: PullRequestReviewSeverityCounts;
    errorCode: string | null;
    safeErrorMessage: string | null;
    findingsPersistedAt: string | null;
    checkRunCompletedAt: string | null;
    startedAt: string;
    completedAt: string | null;
  };
  findings: Omit<PersistedConsolidatedFindingRow, 'id'>[];
  agentRuns: PullRequestReviewDetailAgentRun[];
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PR_LIST_SORT_SQL: Record<`${PullRequestSortBy}:${PullRequestSortOrder}`, string> = {
  'recent:desc': 'COALESCE(rr.completed_at, rr.started_at) DESC, rr.started_at DESC, rr.id DESC',
  'recent:asc': 'COALESCE(rr.completed_at, rr.started_at) ASC, rr.started_at ASC, rr.id ASC',
  'findings:desc': 'COALESCE(fc.total_findings, 0) DESC, rr.started_at DESC, rr.id DESC',
  'findings:asc': 'COALESCE(fc.total_findings, 0) ASC, rr.started_at DESC, rr.id DESC',
  'pr_number:desc': 'rr.pr_number DESC, rr.started_at DESC, rr.id DESC',
  'pr_number:asc': 'rr.pr_number ASC, rr.started_at DESC, rr.id DESC',
};

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIsoString(val: Date | string | null): string | null {
  return val === null ? null : toIsoString(val);
}

export interface ReviewPersistenceStore {
  upsertReviewRunStart(input: ReviewRunStartInput): Promise<ReviewRunStartRecord>;
  persistReviewResultsBeforePublish(input: PersistReviewBeforePublishInput): Promise<void>;
  markReviewRunPublished(input: MarkReviewPublishedInput): Promise<void>;
  markReviewRunTerminal(input: MarkReviewTerminalInput): Promise<void>;
}

function assertPositiveIntId(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TenantIsolationError(`Invalid tenant/resource identifier for ${label}.`);
  }
}

function sha256Hex(parts: Array<string | number | null | undefined>): string {
  return crypto
    .createHash('sha256')
    .update(parts.map((p) => String(p ?? '')).join('|'), 'utf8')
    .digest('hex');
}

function normalizeMessageForHash(message: string): string {
  return message.trim().toLowerCase().replace(/\s+/g, ' ');
}

function computeAgentFindingFingerprint(params: {
  agentId: AgentId;
  isAnchored: boolean;
  filename: string;
  line: number | null;
  category: FindingCategory;
  message: string;
}): string {
  return sha256Hex([
    params.agentId,
    params.isAnchored ? '1' : '0',
    params.filename.trim(),
    params.isAnchored ? params.line : null,
    params.category,
    normalizeMessageForHash(params.message),
  ]);
}

function computeConsolidatedFindingKey(params: {
  isAnchored: boolean;
  filename: string;
  line: number | null;
  category: FindingCategory;
  primaryAgentId: AgentId;
  message: string;
}): string {
  return sha256Hex([
    params.isAnchored ? '1' : '0',
    params.filename.trim(),
    params.isAnchored ? params.line : null,
    params.category,
    params.primaryAgentId,
    normalizeMessageForHash(params.message),
  ]);
}

function sanitizeOptionalText(value: string | undefined, maxLen: number): string | null {
  if (!value) {
    return null;
  }
  const clean = sanitizeSingleLine(value, maxLen);
  return clean.length > 0 ? clean : null;
}

export class PgReviewStore implements ReviewPersistenceStore {
  constructor(private readonly pool: Pool) {}

  async upsertReviewRunStart(input: ReviewRunStartInput): Promise<ReviewRunStartRecord> {
    assertPositiveIntId(input.installationId, 'installationId');
    assertPositiveIntId(input.repositoryId, 'repositoryId');
    assertPositiveIntId(input.pullRequestNumber, 'pullRequestNumber');

    const safeOwner = sanitizeSingleLine(input.repositoryOwner, 100);
    const safeRepo = sanitizeSingleLine(input.repositoryName, 100);
    const fullName = `${safeOwner}/${safeRepo}`;
    const safeModel = sanitizeSingleLine(input.model, 120);
    const safeDeliveryId = sanitizeSingleLine(input.deliveryId, 128);
    const safeJobId = sanitizeSingleLine(input.bullmqJobId, 128);
    const safeCorrelationId = sanitizeOptionalText(input.correlationId, 128);

    return withDatabaseTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO installations (installation_id, status)
         VALUES ($1, 'active')
         ON CONFLICT (installation_id) DO UPDATE
         SET updated_at = now()`,
        [input.installationId]
      );

      await client.query(
        `INSERT INTO repositories (installation_id, repository_id, owner, name, full_name, is_active)
         VALUES ($1, $2, $3, $4, $5, TRUE)
         ON CONFLICT (installation_id, repository_id) DO UPDATE
         SET owner = EXCLUDED.owner,
             name = EXCLUDED.name,
             full_name = EXCLUDED.full_name,
             is_active = TRUE,
             updated_at = now()`,
        [input.installationId, input.repositoryId, safeOwner, safeRepo, fullName]
      );

      const prRes = await client.query<{ id: string }>(
        `INSERT INTO pull_requests (installation_id, repository_id, pr_number, head_sha, state)
         VALUES ($1, $2, $3, $4, 'open')
         ON CONFLICT (installation_id, repository_id, pr_number) DO UPDATE
         SET head_sha = EXCLUDED.head_sha,
             state = 'open',
             updated_at = now()
         RETURNING id`,
        [input.installationId, input.repositoryId, input.pullRequestNumber, input.headSha]
      );
      const pullRequestId = prRes.rows[0].id;

      const runRes = await client.query<{
        id: string;
        status: string;
        check_run_id: string | number | null;
      }>(
        `INSERT INTO review_runs (
           installation_id, repository_id, pull_request_id, pr_number, head_sha,
           bullmq_job_id, delivery_id, correlation_id, status, model
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'in_progress', $9)
         ON CONFLICT (installation_id, repository_id, pr_number, head_sha) DO UPDATE
         SET delivery_id = EXCLUDED.delivery_id,
             bullmq_job_id = EXCLUDED.bullmq_job_id,
             correlation_id = COALESCE(EXCLUDED.correlation_id, review_runs.correlation_id),
             model = EXCLUDED.model,
             status = CASE
               WHEN review_runs.status = 'completed' THEN 'completed'
               ELSE 'in_progress'
             END,
             updated_at = now()
         RETURNING id, status, check_run_id`,
        [
          input.installationId,
          input.repositoryId,
          pullRequestId,
          input.pullRequestNumber,
          input.headSha,
          safeJobId,
          safeDeliveryId,
          safeCorrelationId,
          safeModel,
        ]
      );

      const runRow = runRes.rows[0];
      const succeededAgents = await this.loadSucceededAgentsTx(
        client,
        input.installationId,
        runRow.id,
        safeModel
      );

      return {
        reviewRunId: runRow.id,
        status: runRow.status,
        ...(runRow.check_run_id !== null ? { checkRunId: Number(runRow.check_run_id) } : {}),
        succeededAgents,
      };
    });
  }

  private async loadSucceededAgentsTx(
    client: PoolClient,
    installationId: number,
    reviewRunId: string,
    expectedModel: string
  ): Promise<Partial<Record<AgentId, PersistedPreloadedAgent>>> {
    const agentRes = await client.query<{
      id: string;
      agent_id: AgentId;
      prompt_version: string;
      model: string;
      files_routed: number;
      batches_executed: number;
      batches_planned: number;
      findings_count: number;
      estimated_tokens: number;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
    }>(
      `SELECT id, agent_id, prompt_version, model, files_routed, batches_executed,
              batches_planned, findings_count, estimated_tokens,
              prompt_tokens, completion_tokens, total_tokens
       FROM agent_runs
       WHERE installation_id = $1
         AND review_run_id = $2
         AND status = 'succeeded'
         AND model = $3`,
      [installationId, reviewRunId, expectedModel]
    );

    if (agentRes.rows.length === 0) {
      return {};
    }

    const findingsRes = await client.query<{
      agent_run_id: string;
      agent_id: AgentId;
      prompt_version: string;
      is_anchored: boolean;
      filename: string;
      line_number: number | null;
      severity: Severity;
      category: FindingCategory;
      confidence: Confidence;
      message: string;
      suggestion: string;
    }>(
      `SELECT agent_run_id, agent_id, prompt_version, is_anchored, filename, line_number,
              severity, category, confidence, message, suggestion
       FROM agent_findings
       WHERE installation_id = $1
         AND review_run_id = $2
         AND was_filtered = FALSE
       ORDER BY created_at ASC`,
      [installationId, reviewRunId]
    );

    const byRunId = new Map<
      string,
      { anchored: ReviewFinding[]; unanchored: ReviewFinding[] }
    >();
    for (const f of findingsRes.rows) {
      let bucket = byRunId.get(f.agent_run_id);
      if (!bucket) {
        bucket = { anchored: [], unanchored: [] };
        byRunId.set(f.agent_run_id, bucket);
      }
      const finding: ReviewFinding = {
        severity: f.severity,
        category: f.category,
        filename: f.filename,
        line: f.is_anchored ? f.line_number : null,
        message: f.message,
        suggestion: f.suggestion,
        confidence: f.confidence,
        agentId: f.agent_id,
        promptVersion: f.prompt_version,
      };
      if (f.is_anchored && f.line_number !== null) {
        bucket.anchored.push(finding);
      } else {
        bucket.unanchored.push(finding);
      }
    }

    const result: Partial<Record<AgentId, PersistedPreloadedAgent>> = {};
    for (const row of agentRes.rows) {
      const bucket = byRunId.get(row.id) ?? { anchored: [], unanchored: [] };
      const report: AgentExecutionReport = {
        agentId: row.agent_id,
        promptVersion: row.prompt_version,
        status: 'succeeded',
        filesRouted: row.files_routed,
        batchesExecuted: row.batches_executed,
        batchesPlanned: row.batches_planned,
        findingsCount: row.findings_count,
        estimatedTokens: row.estimated_tokens,
        ...(row.total_tokens > 0
          ? {
              usage: {
                promptTokens: row.prompt_tokens,
                completionTokens: row.completion_tokens,
                totalTokens: row.total_tokens,
              },
            }
          : {}),
      };
      result[row.agent_id] = {
        report,
        anchored: bucket.anchored,
        unanchored: bucket.unanchored,
      };
    }

    return result;
  }

  async persistReviewResultsBeforePublish(
    input: PersistReviewBeforePublishInput
  ): Promise<void> {
    assertPositiveIntId(input.installationId, 'installationId');
    const { reviewResult } = input;

    await withDatabaseTransaction(this.pool, async (client) => {
      const runCheck = await client.query<{ id: string }>(
        `SELECT id FROM review_runs WHERE installation_id = $1 AND id = $2 FOR UPDATE`,
        [input.installationId, input.reviewRunId]
      );
      if (runCheck.rows.length === 0) {
        throw new TenantIsolationError(
          'Review run does not exist for the supplied installation_id.'
        );
      }

      const agentRunIds = new Map<AgentId, string>();
      const agentPromptVersions = new Map<AgentId, string>();

      for (const report of reviewResult.agentReports ?? []) {
        const upsertedAgent = await client.query<{ id: string }>(
          `INSERT INTO agent_runs (
             installation_id, review_run_id, agent_id, prompt_version, model, status,
             attempt_count, files_routed, batches_planned, batches_executed, findings_count,
             estimated_tokens, prompt_tokens, completion_tokens, total_tokens,
             error_code, safe_message, completed_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, now())
           ON CONFLICT (installation_id, review_run_id, agent_id) DO UPDATE
           SET prompt_version = EXCLUDED.prompt_version,
               model = EXCLUDED.model,
               status = EXCLUDED.status,
               attempt_count = CASE
                 WHEN agent_runs.status = 'succeeded' AND EXCLUDED.status = 'succeeded'
                 THEN agent_runs.attempt_count
                 ELSE agent_runs.attempt_count + 1
               END,
               files_routed = EXCLUDED.files_routed,
               batches_planned = EXCLUDED.batches_planned,
               batches_executed = EXCLUDED.batches_executed,
               findings_count = EXCLUDED.findings_count,
               estimated_tokens = EXCLUDED.estimated_tokens,
               prompt_tokens = EXCLUDED.prompt_tokens,
               completion_tokens = EXCLUDED.completion_tokens,
               total_tokens = EXCLUDED.total_tokens,
               error_code = EXCLUDED.error_code,
               safe_message = EXCLUDED.safe_message,
               completed_at = now()
           RETURNING id`,
          [
            input.installationId,
            input.reviewRunId,
            report.agentId,
            sanitizeSingleLine(report.promptVersion, 60),
            sanitizeSingleLine(reviewResult.model, 120),
            report.status,
            report.filesRouted,
            report.batchesPlanned,
            report.batchesExecuted,
            report.findingsCount,
            report.estimatedTokens,
            report.usage?.promptTokens ?? 0,
            report.usage?.completionTokens ?? 0,
            report.usage?.totalTokens ?? 0,
            sanitizeOptionalText(report.errorCode, 80),
            sanitizeOptionalText(report.safeMessage, 300),
          ]
        );
        agentRunIds.set(report.agentId, upsertedAgent.rows[0].id);
        agentPromptVersions.set(report.agentId, report.promptVersion);
      }

      const ensureAgentRunId = async (agentId: AgentId, promptVersion: string): Promise<string> => {
        const existing = agentRunIds.get(agentId);
        if (existing) {
          return existing;
        }
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO agent_runs (
             installation_id, review_run_id, agent_id, prompt_version, model, status
           )
           VALUES ($1, $2, $3, $4, $5, 'succeeded')
           ON CONFLICT (installation_id, review_run_id, agent_id) DO UPDATE
           SET prompt_version = EXCLUDED.prompt_version
           RETURNING id`,
          [
            input.installationId,
            input.reviewRunId,
            agentId,
            sanitizeSingleLine(promptVersion, 60),
            sanitizeSingleLine(reviewResult.model, 120),
          ]
        );
        agentRunIds.set(agentId, inserted.rows[0].id);
        agentPromptVersions.set(agentId, promptVersion);
        return inserted.rows[0].id;
      };

      const upsertAgentFinding = async (params: {
        agentId: AgentId;
        promptVersion: string;
        isAnchored: boolean;
        filename: string;
        line: number | null;
        severity: Severity;
        category: FindingCategory;
        confidence: Confidence;
        message: string;
        suggestion: string;
        wasFiltered: boolean;
        filterReason?: string;
      }): Promise<{ agentFindingId: string; agentRunId: string }> => {
        const agentRunId = await ensureAgentRunId(params.agentId, params.promptVersion);
        const safeFile = sanitizeSingleLine(params.filename, 500);
        const safeMsg = sanitizeMultiLine(params.message, 2000);
        const safeSuggestion = sanitizeMultiLine(params.suggestion, 2000);
        const fingerprint = computeAgentFindingFingerprint({
          agentId: params.agentId,
          isAnchored: params.isAnchored,
          filename: safeFile,
          line: params.line,
          category: params.category,
          message: safeMsg,
        });

        const res = await client.query<{ id: string }>(
          `INSERT INTO agent_findings (
             installation_id, review_run_id, agent_run_id, agent_id, prompt_version,
             finding_fingerprint, is_anchored, filename, line_number,
             severity, category, confidence, message, suggestion,
             was_filtered, filter_reason
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
           ON CONFLICT (installation_id, agent_run_id, finding_fingerprint) DO UPDATE
           SET severity = EXCLUDED.severity,
               confidence = EXCLUDED.confidence,
               suggestion = EXCLUDED.suggestion,
               was_filtered = EXCLUDED.was_filtered,
               filter_reason = EXCLUDED.filter_reason
           RETURNING id`,
          [
            input.installationId,
            input.reviewRunId,
            agentRunId,
            params.agentId,
            sanitizeSingleLine(params.promptVersion, 60),
            fingerprint,
            params.isAnchored,
            safeFile,
            params.isAnchored ? params.line : null,
            params.severity,
            params.category,
            params.confidence,
            safeMsg,
            safeSuggestion,
            params.wasFiltered,
            sanitizeOptionalText(params.filterReason, 120),
          ]
        );
        return { agentFindingId: res.rows[0].id, agentRunId };
      };

      // Audit filtered findings if any
      for (const filtered of reviewResult.aggregation?.filteredFindings ?? []) {
        const agentId = filtered.agentId ?? 'security';
        const promptVersion =
          filtered.promptVersion ?? agentPromptVersions.get(agentId) ?? `${agentId}-v1`;
        await upsertAgentFinding({
          agentId,
          promptVersion,
          isAnchored: filtered.line !== null,
          filename: filtered.filename,
          line: filtered.line,
          severity: filtered.severity,
          category: filtered.category,
          confidence: filtered.confidence,
          message: `Filtered finding (${filtered.reason})`,
          suggestion: 'Audit record only.',
          wasFiltered: true,
          filterReason: filtered.reason,
        });
      }

      // Replace consolidated findings + sources atomically so retries are idempotent
      await client.query(
        `DELETE FROM findings WHERE installation_id = $1 AND review_run_id = $2`,
        [input.installationId, input.reviewRunId]
      );

      const allConsolidated: Array<{ finding: ReviewFinding; isAnchored: boolean }> = [
        ...reviewResult.findings.map((finding) => ({ finding, isAnchored: true })),
        ...reviewResult.unanchored.map((finding) => ({ finding, isAnchored: false })),
      ];

      for (let idx = 0; idx < allConsolidated.length; idx++) {
        const { finding, isAnchored } = allConsolidated[idx];
        const primaryAgentId: AgentId =
          finding.agentId ?? finding.sources?.[0]?.agentId ?? 'security';
        const sourcesToPersist: FindingSourceAttribution[] =
          finding.sources && finding.sources.length > 0
            ? finding.sources
            : [
                {
                  agentId: primaryAgentId,
                  promptVersion:
                    finding.promptVersion ??
                    agentPromptVersions.get(primaryAgentId) ??
                    `${primaryAgentId}-v1`,
                  severity: finding.severity,
                  confidence: finding.confidence,
                  category: finding.category,
                  line: finding.line,
                  message: finding.message,
                  suggestion: finding.suggestion,
                },
              ];

        const safeFile = sanitizeSingleLine(finding.filename, 500);
        const safeMsg = sanitizeMultiLine(finding.message, 2000);
        const safeSuggestion = sanitizeMultiLine(finding.suggestion, 2000);
        const consolidatedKey = computeConsolidatedFindingKey({
          isAnchored,
          filename: safeFile,
          line: finding.line,
          category: finding.category,
          primaryAgentId,
          message: safeMsg,
        });
        const supportingAgents = Array.from(new Set(sourcesToPersist.map((s) => s.agentId)));

        const insertedFinding = await client.query<{ id: string }>(
          `INSERT INTO findings (
             installation_id, review_run_id, consolidated_key, sort_order,
             is_anchored, filename, line_number, severity, category, confidence,
             primary_agent_id, supporting_agents, agreement_count,
             has_conflict, conflict_note, message, suggestion
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17)
           ON CONFLICT (installation_id, review_run_id, consolidated_key) DO UPDATE
           SET sort_order = EXCLUDED.sort_order,
               severity = EXCLUDED.severity,
               confidence = EXCLUDED.confidence,
               supporting_agents = EXCLUDED.supporting_agents,
               agreement_count = EXCLUDED.agreement_count,
               has_conflict = EXCLUDED.has_conflict,
               conflict_note = EXCLUDED.conflict_note,
               message = EXCLUDED.message,
               suggestion = EXCLUDED.suggestion
           RETURNING id`,
          [
            input.installationId,
            input.reviewRunId,
            consolidatedKey,
            idx,
            isAnchored,
            safeFile,
            isAnchored ? finding.line : null,
            finding.severity,
            finding.category,
            finding.confidence,
            primaryAgentId,
            JSON.stringify(supportingAgents),
            finding.agreementCount ?? Math.max(1, supportingAgents.length),
            Boolean(finding.hasConflict),
            sanitizeOptionalText(finding.conflictNote, 500),
            safeMsg,
            safeSuggestion,
          ]
        );
        const findingId = insertedFinding.rows[0].id;

        for (const source of sourcesToPersist) {
          const sourceAnchored = source.line !== null && Number.isInteger(source.line) && source.line >= 1;
          const { agentFindingId, agentRunId } = await upsertAgentFinding({
            agentId: source.agentId,
            promptVersion: source.promptVersion,
            isAnchored: sourceAnchored,
            filename: safeFile,
            line: source.line,
            severity: source.severity,
            category: source.category,
            confidence: source.confidence,
            message: source.message,
            suggestion: source.suggestion,
            wasFiltered: false,
          });

          await client.query(
            `INSERT INTO finding_sources (
               installation_id, review_run_id, finding_id, agent_finding_id, agent_run_id,
               agent_id, prompt_version, original_severity, original_confidence,
               original_category, original_line
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (installation_id, finding_id, agent_finding_id) DO NOTHING`,
            [
              input.installationId,
              input.reviewRunId,
              findingId,
              agentFindingId,
              agentRunId,
              source.agentId,
              sanitizeSingleLine(source.promptVersion, 60),
              source.severity,
              source.confidence,
              source.category,
              source.line,
            ]
          );
        }
      }

      const agg = reviewResult.aggregation;
      const safeSummary = input.summaryMarkdown
        ? sanitizeMultiLine(input.summaryMarkdown, 8000)
        : null;

      await client.query(
        `UPDATE review_runs
         SET coverage_status = $3,
             files_received = $4,
             files_reviewed = $5,
             files_excluded_by_policy = $6,
             files_skipped_by_limits = $7,
             files_truncated = $8,
             unparseable_files = $9,
             hit_file_listing_cap = $10,
             prompt_tokens = $11,
             completion_tokens = $12,
             total_tokens = $13,
             estimated_cost_usd = $14,
             filtered_findings_count = $15,
             revalidated_unanchored_count = $16,
             conflict_findings_count = $17,
             summary_markdown = COALESCE($18, summary_markdown),
             findings_persisted_at = COALESCE(findings_persisted_at, now()),
             updated_at = now()
         WHERE installation_id = $1 AND id = $2`,
        [
          input.installationId,
          input.reviewRunId,
          reviewResult.coverage.status,
          reviewResult.coverage.filesReceived,
          reviewResult.coverage.filesReviewed,
          reviewResult.coverage.filesExcludedByPolicy,
          reviewResult.coverage.filesSkippedByLimits,
          reviewResult.coverage.filesTruncated,
          reviewResult.coverage.unparseableFiles,
          reviewResult.coverage.hitFileListingCap,
          reviewResult.usage?.promptTokens ?? 0,
          reviewResult.usage?.completionTokens ?? 0,
          reviewResult.usage?.totalTokens ?? reviewResult.budget?.tokensConsumed ?? 0,
          reviewResult.budget?.estimatedCostUsd ?? 0,
          agg?.filteredOutCount ?? 0,
          agg?.revalidatedToUnanchoredCount ?? 0,
          agg?.conflictCount ?? 0,
          safeSummary,
        ]
      );
    });
  }

  async markReviewRunPublished(input: MarkReviewPublishedInput): Promise<void> {
    assertPositiveIntId(input.installationId, 'installationId');
    const res = await this.pool.query(
      `UPDATE review_runs
       SET status = 'completed',
           conclusion = $3,
           check_run_id = COALESCE($4, check_run_id),
           check_run_completed_at = COALESCE(check_run_completed_at, now()),
           completed_at = COALESCE(completed_at, now()),
           updated_at = now()
       WHERE installation_id = $1 AND id = $2`,
      [input.installationId, input.reviewRunId, input.conclusion, input.checkRunId ?? null]
    );
    if (res.rowCount === 0) {
      throw new TenantIsolationError(
        'Cannot complete review_run: record not found for supplied installation_id.'
      );
    }
  }

  async markReviewRunTerminal(input: MarkReviewTerminalInput): Promise<void> {
    assertPositiveIntId(input.installationId, 'installationId');
    await this.pool.query(
      `UPDATE review_runs
       SET status = $3,
           conclusion = COALESCE($4, conclusion),
           check_run_id = COALESCE($5, check_run_id),
           error_code = COALESCE($6, error_code),
           safe_error_message = COALESCE($7, safe_error_message),
           completed_at = COALESCE(completed_at, now()),
           updated_at = now()
       WHERE installation_id = $1 AND id = $2`,
      [
        input.installationId,
        input.reviewRunId,
        input.status,
        input.conclusion ?? null,
        input.checkRunId ?? null,
        sanitizeOptionalText(input.errorCode, 80),
        sanitizeOptionalText(input.safeErrorMessage, 500),
      ]
    );
  }

  async getReviewRunByHeadSha(params: {
    installationId: number;
    repositoryId: number;
    pullRequestNumber: number;
    headSha: string;
  }): Promise<PersistedReviewRunRow | null> {
    assertPositiveIntId(params.installationId, 'installationId');
    assertPositiveIntId(params.repositoryId, 'repositoryId');
    assertPositiveIntId(params.pullRequestNumber, 'pullRequestNumber');

    const res = await this.pool.query<{
      id: string;
      installation_id: string | number;
      repository_id: string | number;
      pr_number: number;
      head_sha: string;
      bullmq_job_id: string;
      delivery_id: string;
      status: string;
      coverage_status: string | null;
      conclusion: string | null;
      model: string;
      check_run_id: string | number | null;
      files_received: number;
      files_reviewed: number;
      total_tokens: number;
      filtered_findings_count: number;
      revalidated_unanchored_count: number;
      conflict_findings_count: number;
      findings_persisted_at: Date | null;
      check_run_completed_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT id, installation_id, repository_id, pr_number, head_sha, bullmq_job_id,
              delivery_id, status, coverage_status, conclusion, model, check_run_id,
              files_received, files_reviewed, total_tokens,
              filtered_findings_count, revalidated_unanchored_count, conflict_findings_count,
              findings_persisted_at, check_run_completed_at, completed_at
       FROM review_runs
       WHERE installation_id = $1
         AND repository_id = $2
         AND pr_number = $3
         AND head_sha = $4`,
      [params.installationId, params.repositoryId, params.pullRequestNumber, params.headSha]
    );
    if (res.rows.length === 0) {
      return null;
    }
    const r = res.rows[0];
    return {
      id: r.id,
      installationId: Number(r.installation_id),
      repositoryId: Number(r.repository_id),
      prNumber: r.pr_number,
      headSha: r.head_sha,
      bullmqJobId: r.bullmq_job_id,
      deliveryId: r.delivery_id,
      status: r.status,
      coverageStatus: r.coverage_status,
      conclusion: r.conclusion,
      model: r.model,
      checkRunId: r.check_run_id !== null ? Number(r.check_run_id) : null,
      filesReceived: r.files_received,
      filesReviewed: r.files_reviewed,
      totalTokens: r.total_tokens,
      filteredFindingsCount: r.filtered_findings_count,
      revalidatedUnanchoredCount: r.revalidated_unanchored_count,
      conflictFindingsCount: r.conflict_findings_count,
      findingsPersistedAt: r.findings_persisted_at,
      checkRunCompletedAt: r.check_run_completed_at,
      completedAt: r.completed_at,
    };
  }

  async getAgentRunsForReview(params: {
    installationId: number;
    reviewRunId: string;
  }): Promise<PersistedAgentRunRow[]> {
    assertPositiveIntId(params.installationId, 'installationId');
    const res = await this.pool.query<{
      id: string;
      agent_id: AgentId;
      prompt_version: string;
      model: string;
      status: string;
      attempt_count: number;
      findings_count: number;
      total_tokens: number;
      error_code: string | null;
      safe_message: string | null;
    }>(
      `SELECT id, agent_id, prompt_version, model, status, attempt_count,
              findings_count, total_tokens, error_code, safe_message
       FROM agent_runs
       WHERE installation_id = $1 AND review_run_id = $2
       ORDER BY agent_id ASC`,
      [params.installationId, params.reviewRunId]
    );
    return res.rows.map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      promptVersion: r.prompt_version,
      model: r.model,
      status: r.status,
      attemptCount: r.attempt_count,
      findingsCount: r.findings_count,
      totalTokens: r.total_tokens,
      errorCode: r.error_code,
      safeMessage: r.safe_message,
    }));
  }

  async getConsolidatedFindingsForReview(params: {
    installationId: number;
    reviewRunId: string;
  }): Promise<PersistedConsolidatedFindingRow[]> {
    assertPositiveIntId(params.installationId, 'installationId');
    const findingsRes = await this.pool.query<{
      id: string;
      sort_order: number;
      is_anchored: boolean;
      filename: string;
      line_number: number | null;
      severity: Severity;
      category: FindingCategory;
      confidence: Confidence;
      primary_agent_id: AgentId;
      supporting_agents: AgentId[];
      agreement_count: number;
      has_conflict: boolean;
      conflict_note: string | null;
      message: string;
      suggestion: string;
    }>(
      `SELECT id, sort_order, is_anchored, filename, line_number, severity, category,
              confidence, primary_agent_id, supporting_agents, agreement_count,
              has_conflict, conflict_note, message, suggestion
       FROM findings
       WHERE installation_id = $1 AND review_run_id = $2
       ORDER BY sort_order ASC`,
      [params.installationId, params.reviewRunId]
    );

    if (findingsRes.rows.length === 0) {
      return [];
    }

    const sourcesRes = await this.pool.query<{
      finding_id: string;
      agent_id: AgentId;
      prompt_version: string;
      original_severity: Severity;
      original_confidence: Confidence;
      original_category: FindingCategory;
      original_line: number | null;
      message: string;
      suggestion: string;
    }>(
      `SELECT fs.finding_id, fs.agent_id, fs.prompt_version, fs.original_severity,
              fs.original_confidence, fs.original_category, fs.original_line,
              af.message, af.suggestion
       FROM finding_sources fs
       JOIN agent_findings af
         ON af.installation_id = fs.installation_id
        AND af.id = fs.agent_finding_id
       WHERE fs.installation_id = $1 AND fs.review_run_id = $2
       ORDER BY fs.agent_id ASC`,
      [params.installationId, params.reviewRunId]
    );

    const sourcesByFinding = new Map<string, FindingSourceAttribution[]>();
    for (const s of sourcesRes.rows) {
      const list = sourcesByFinding.get(s.finding_id) ?? [];
      list.push({
        agentId: s.agent_id,
        promptVersion: s.prompt_version,
        severity: s.original_severity,
        confidence: s.original_confidence,
        category: s.original_category,
        line: s.original_line,
        message: s.message,
        suggestion: s.suggestion,
      });
      sourcesByFinding.set(s.finding_id, list);
    }

    return findingsRes.rows.map((r) => ({
      id: r.id,
      sortOrder: r.sort_order,
      isAnchored: r.is_anchored,
      filename: r.filename,
      line: r.line_number,
      severity: r.severity,
      category: r.category,
      confidence: r.confidence,
      primaryAgentId: r.primary_agent_id,
      supportingAgents: Array.isArray(r.supporting_agents) ? r.supporting_agents : [],
      agreementCount: r.agreement_count,
      hasConflict: r.has_conflict,
      conflictNote: r.conflict_note,
      message: r.message,
      suggestion: r.suggestion,
      sources: sourcesByFinding.get(r.id) ?? [],
    }));
  }

  /**
   * Read-only bounded overview aggregation for the local-only dashboard API.
   * Queries existing Phase 5 tables using parameterized SQL and omits installation IDs and secrets.
   */
  async getDashboardOverview(options: { recentLimit?: number } = {}): Promise<DashboardOverviewData> {
    const rawLimit = options.recentLimit ?? 10;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 50) {
      throw new Error('Invalid recentLimit: expected an integer between 1 and 50.');
    }
    const recentLimit = rawLimit;

    const [runsSummaryRes, findingsSummaryRes, specialistRes, dailyRes, recentRes] =
      await Promise.all([
        this.pool.query<{
          total_reviews: number;
          completed_reviews: number;
          failed_reviews: number;
          in_progress_reviews: number;
        }>(
          `SELECT
             COUNT(*)::int AS total_reviews,
             COUNT(*) FILTER (WHERE status = 'completed')::int AS completed_reviews,
             COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_reviews,
             COUNT(*) FILTER (WHERE status = 'in_progress')::int AS in_progress_reviews
           FROM review_runs`
        ),
        this.pool.query<{
          total_findings: number;
          critical_count: number;
          high_count: number;
          medium_count: number;
          low_count: number;
          info_count: number;
        }>(
          `SELECT
             COUNT(*)::int AS total_findings,
             COUNT(*) FILTER (WHERE severity = 'critical')::int AS critical_count,
             COUNT(*) FILTER (WHERE severity = 'high')::int AS high_count,
             COUNT(*) FILTER (WHERE severity = 'medium')::int AS medium_count,
             COUNT(*) FILTER (WHERE severity = 'low')::int AS low_count,
             COUNT(*) FILTER (WHERE severity = 'info')::int AS info_count
           FROM findings`
        ),
        this.pool.query<{
          agent_id: AgentId;
          count: number;
        }>(
          `SELECT primary_agent_id AS agent_id, COUNT(*)::int AS count
           FROM findings
           GROUP BY primary_agent_id
           ORDER BY primary_agent_id ASC`
        ),
        this.pool.query<{
          date: string;
          count: number;
        }>(
          `WITH days AS (
             SELECT generate_series(
               ((now() AT TIME ZONE 'UTC')::date - INTERVAL '6 days')::date,
               (now() AT TIME ZONE 'UTC')::date,
               INTERVAL '1 day'
             )::date AS day
           )
           SELECT
             to_char(days.day, 'YYYY-MM-DD') AS date,
             COUNT(rr.id)::int AS count
           FROM days
           LEFT JOIN review_runs rr
             ON (rr.started_at AT TIME ZONE 'UTC')::date = days.day
           GROUP BY days.day
           ORDER BY days.day ASC`
        ),
        this.pool.query<{
          review_run_id: string;
          repository: string;
          pr_number: number;
          head_sha: string;
          status: string;
          coverage_status: string | null;
          conclusion: string | null;
          findings_count: number;
          activity_at: Date;
        }>(
          `SELECT
             rr.id AS review_run_id,
             COALESCE(r.full_name, 'unknown') AS repository,
             rr.pr_number,
             LEFT(rr.head_sha, 12) AS head_sha,
             rr.status,
             rr.coverage_status,
             rr.conclusion,
             COALESCE(fc.findings_count, 0)::int AS findings_count,
             COALESCE(rr.completed_at, rr.started_at) AS activity_at
           FROM review_runs rr
           LEFT JOIN repositories r
             ON r.installation_id = rr.installation_id
            AND r.repository_id = rr.repository_id
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS findings_count
             FROM findings f
             WHERE f.installation_id = rr.installation_id
               AND f.review_run_id = rr.id
           ) fc ON TRUE
           ORDER BY COALESCE(rr.completed_at, rr.started_at) DESC, rr.started_at DESC
           LIMIT $1`,
          [recentLimit]
        ),
      ]);

    const runRow = runsSummaryRes.rows[0];
    const findingRow = findingsSummaryRes.rows[0];

    return {
      summary: {
        totalReviewRuns: runRow?.total_reviews ?? 0,
        completedReviews: runRow?.completed_reviews ?? 0,
        failedReviews: runRow?.failed_reviews ?? 0,
        inProgressReviews: runRow?.in_progress_reviews ?? 0,
        totalFindings: findingRow?.total_findings ?? 0,
        severityCounts: {
          critical: findingRow?.critical_count ?? 0,
          high: findingRow?.high_count ?? 0,
          medium: findingRow?.medium_count ?? 0,
          low: findingRow?.low_count ?? 0,
          info: findingRow?.info_count ?? 0,
        },
      },
      dailyReviews: dailyRes.rows.map((row) => ({
        date: row.date,
        count: row.count,
      })),
      findingsBySpecialist: specialistRes.rows.map((row) => ({
        agentId: row.agent_id,
        count: row.count,
      })),
      recentActivity: recentRes.rows.map((row) => ({
        reviewRunId: row.review_run_id,
        repository: row.repository,
        prNumber: row.pr_number,
        headSha: row.head_sha,
        status: row.status,
        coverageStatus: row.coverage_status,
        conclusion: row.conclusion,
        findingsCount: row.findings_count,
        timestamp:
          row.activity_at instanceof Date
            ? row.activity_at.toISOString()
            : new Date(row.activity_at).toISOString(),
      })),
    };
  }

  /**
   * Read-only paginated Pull Request review list with parameterized filtering and allow-listed sorting.
   * Joins strictly on tenant composite keys and omits installation IDs and secrets from returned DTOs.
   */
  async listPullRequestReviews(
    options: ListPullRequestReviewsOptions = {}
  ): Promise<ListPullRequestReviewsResult> {
    if (options.installationId !== undefined) {
      assertPositiveIntId(options.installationId, 'installationId');
    }

    const page = options.page ?? 1;
    const pageSize = options.pageSize ?? 20;
    if (!Number.isInteger(page) || page < 1 || page > 10000) {
      throw new Error('Invalid page: expected an integer between 1 and 10000.');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) {
      throw new Error('Invalid pageSize: expected an integer between 1 and 50.');
    }

    const status = options.status ?? 'all';
    const coverage = options.coverage ?? 'all';
    const sortBy = options.sortBy ?? 'recent';
    const sortOrder = options.sortOrder ?? 'desc';
    const orderBySql = PR_LIST_SORT_SQL[`${sortBy}:${sortOrder}`];
    if (!orderBySql) {
      throw new Error('Invalid sort parameters.');
    }

    const rawQ = options.q?.trim() ?? '';
    if (rawQ.length > 100) {
      throw new Error('Invalid search query: max 100 characters.');
    }

    const whereClauses: string[] = [];
    const filterValues: unknown[] = [];
    const pushParam = (val: unknown): string => {
      filterValues.push(val);
      return `$${filterValues.length}`;
    };

    if (options.installationId !== undefined) {
      whereClauses.push(`rr.installation_id = ${pushParam(options.installationId)}`);
    }
    if (status !== 'all') {
      whereClauses.push(`rr.status = ${pushParam(status)}`);
    }
    if (coverage !== 'all') {
      whereClauses.push(`rr.coverage_status = ${pushParam(coverage)}`);
    }
    if (rawQ.length > 0) {
      const escaped = escapeSqlLikePattern(rawQ);
      const containsParam = pushParam(`%${escaped}%`);
      const prefixParam = pushParam(`${escaped}%`);
      const exactPrParam = pushParam(rawQ.replace(/^#/, ''));
      whereClauses.push(
        `(COALESCE(r.full_name, '') ILIKE ${containsParam} ESCAPE '\\' OR rr.pr_number::text = ${exactPrParam} OR rr.head_sha ILIKE ${prefixParam} ESCAPE '\\')`
      );
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRes = await this.pool.query<{ total_items: number }>(
      `SELECT COUNT(*)::int AS total_items
       FROM review_runs rr
       LEFT JOIN repositories r
         ON r.installation_id = rr.installation_id
        AND r.repository_id = rr.repository_id
       ${whereSql}`,
      filterValues
    );

    const totalItems = countRes.rows[0]?.total_items ?? 0;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const offset = (page - 1) * pageSize;

    const listValues = [...filterValues, pageSize, offset];
    const limitParam = `$${filterValues.length + 1}`;
    const offsetParam = `$${filterValues.length + 2}`;

    const rowsRes = await this.pool.query<{
      review_run_id: string;
      repository: string;
      owner: string;
      repo_name: string;
      pr_number: number;
      pr_state: string;
      head_sha: string;
      status: string;
      coverage_status: string | null;
      conclusion: string | null;
      model: string;
      files_received: number;
      files_reviewed: number;
      total_tokens: number;
      total_findings: number;
      anchored_count: number;
      unanchored_count: number;
      critical_count: number;
      high_count: number;
      medium_count: number;
      low_count: number;
      info_count: number;
      started_at: Date;
      completed_at: Date | null;
      updated_at: Date;
    }>(
      `SELECT
         rr.id AS review_run_id,
         COALESCE(r.full_name, 'unknown') AS repository,
         COALESCE(r.owner, 'unknown') AS owner,
         COALESCE(r.name, 'unknown') AS repo_name,
         rr.pr_number,
         COALESCE(pr.state, 'open') AS pr_state,
         rr.head_sha,
         rr.status,
         rr.coverage_status,
         rr.conclusion,
         rr.model,
         rr.files_received,
         rr.files_reviewed,
         rr.total_tokens,
         COALESCE(fc.total_findings, 0)::int AS total_findings,
         COALESCE(fc.anchored_count, 0)::int AS anchored_count,
         COALESCE(fc.unanchored_count, 0)::int AS unanchored_count,
         COALESCE(fc.critical_count, 0)::int AS critical_count,
         COALESCE(fc.high_count, 0)::int AS high_count,
         COALESCE(fc.medium_count, 0)::int AS medium_count,
         COALESCE(fc.low_count, 0)::int AS low_count,
         COALESCE(fc.info_count, 0)::int AS info_count,
         rr.started_at,
         rr.completed_at,
         rr.updated_at
       FROM review_runs rr
       LEFT JOIN repositories r
         ON r.installation_id = rr.installation_id
        AND r.repository_id = rr.repository_id
       LEFT JOIN pull_requests pr
         ON pr.installation_id = rr.installation_id
        AND pr.id = rr.pull_request_id
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*)::int AS total_findings,
           COUNT(*) FILTER (WHERE is_anchored = TRUE)::int AS anchored_count,
           COUNT(*) FILTER (WHERE is_anchored = FALSE)::int AS unanchored_count,
           COUNT(*) FILTER (WHERE severity = 'critical')::int AS critical_count,
           COUNT(*) FILTER (WHERE severity = 'high')::int AS high_count,
           COUNT(*) FILTER (WHERE severity = 'medium')::int AS medium_count,
           COUNT(*) FILTER (WHERE severity = 'low')::int AS low_count,
           COUNT(*) FILTER (WHERE severity = 'info')::int AS info_count
         FROM findings f
         WHERE f.installation_id = rr.installation_id
           AND f.review_run_id = rr.id
       ) fc ON TRUE
       ${whereSql}
       ORDER BY ${orderBySql}
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      listValues
    );

    return {
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
      },
      items: rowsRes.rows.map((row) => ({
        reviewRunId: row.review_run_id,
        repository: row.repository,
        owner: row.owner,
        repoName: row.repo_name,
        prNumber: row.pr_number,
        prState: row.pr_state,
        headSha: row.head_sha,
        status: row.status,
        coverageStatus: row.coverage_status,
        conclusion: row.conclusion,
        model: row.model,
        filesReceived: row.files_received,
        filesReviewed: row.files_reviewed,
        totalTokens: row.total_tokens,
        findingsCount: row.total_findings,
        anchoredCount: row.anchored_count,
        unanchoredCount: row.unanchored_count,
        severityCounts: {
          critical: row.critical_count,
          high: row.high_count,
          medium: row.medium_count,
          low: row.low_count,
          info: row.info_count,
        },
        startedAt: toIsoString(row.started_at),
        completedAt: toNullableIsoString(row.completed_at),
        updatedAt: toIsoString(row.updated_at),
      })),
    };
  }

  /**
   * Read-only PR review detail with consolidated findings, relational finding_sources provenance,
   * and per-specialist agent_runs execution metadata. Omits installation IDs and secrets from output.
   */
  async getPullRequestReviewDetail(options: {
    reviewRunId: string;
    installationId?: number;
  }): Promise<PullRequestReviewDetailResult | null> {
    if (!UUID_REGEX.test(options.reviewRunId)) {
      throw new Error('Invalid reviewRunId: expected a valid UUID.');
    }
    if (options.installationId !== undefined) {
      assertPositiveIntId(options.installationId, 'installationId');
    }

    const params: unknown[] = [options.reviewRunId];
    const tenantClause =
      options.installationId !== undefined
        ? `AND rr.installation_id = $${params.push(options.installationId)}`
        : '';

    const runRes = await this.pool.query<{
      id: string;
      installation_id: string | number;
      repository: string;
      owner: string;
      repo_name: string;
      pr_number: number;
      pr_state: string;
      head_sha: string;
      status: string;
      coverage_status: string | null;
      conclusion: string | null;
      model: string;
      check_run_id: string | number | null;
      files_received: number;
      files_reviewed: number;
      files_excluded_by_policy: number;
      files_skipped_by_limits: number;
      files_truncated: number;
      unparseable_files: number;
      hit_file_listing_cap: boolean;
      prompt_tokens: number;
      completion_tokens: number;
      total_tokens: number;
      estimated_cost_usd: number;
      filtered_findings_count: number;
      revalidated_unanchored_count: number;
      conflict_findings_count: number;
      error_code: string | null;
      safe_error_message: string | null;
      findings_persisted_at: Date | null;
      check_run_completed_at: Date | null;
      started_at: Date;
      completed_at: Date | null;
    }>(
      `SELECT
         rr.id,
         rr.installation_id,
         COALESCE(r.full_name, 'unknown') AS repository,
         COALESCE(r.owner, 'unknown') AS owner,
         COALESCE(r.name, 'unknown') AS repo_name,
         rr.pr_number,
         COALESCE(pr.state, 'open') AS pr_state,
         rr.head_sha,
         rr.status,
         rr.coverage_status,
         rr.conclusion,
         rr.model,
         rr.check_run_id,
         rr.files_received,
         rr.files_reviewed,
         rr.files_excluded_by_policy,
         rr.files_skipped_by_limits,
         rr.files_truncated,
         rr.unparseable_files,
         rr.hit_file_listing_cap,
         rr.prompt_tokens,
         rr.completion_tokens,
         rr.total_tokens,
         rr.estimated_cost_usd,
         rr.filtered_findings_count,
         rr.revalidated_unanchored_count,
         rr.conflict_findings_count,
         rr.error_code,
         rr.safe_error_message,
         rr.findings_persisted_at,
         rr.check_run_completed_at,
         rr.started_at,
         rr.completed_at
       FROM review_runs rr
       LEFT JOIN repositories r
         ON r.installation_id = rr.installation_id
        AND r.repository_id = rr.repository_id
       LEFT JOIN pull_requests pr
         ON pr.installation_id = rr.installation_id
        AND pr.id = rr.pull_request_id
       WHERE rr.id = $1
         ${tenantClause}`,
      params
    );

    if (runRes.rows.length === 0) {
      return null;
    }

    const row = runRes.rows[0];
    const tenantId = Number(row.installation_id);

    const [findingsRows, agentRows] = await Promise.all([
      this.getConsolidatedFindingsForReview({
        installationId: tenantId,
        reviewRunId: row.id,
      }),
      this.getAgentRunsForReview({
        installationId: tenantId,
        reviewRunId: row.id,
      }),
    ]);

    const severityCounts: PullRequestReviewSeverityCounts = {
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      info: 0,
    };
    let anchoredCount = 0;
    let unanchoredCount = 0;

    for (const f of findingsRows) {
      severityCounts[f.severity]++;
      if (f.isAnchored) {
        anchoredCount++;
      } else {
        unanchoredCount++;
      }
    }

    return {
      review: {
        reviewRunId: row.id,
        repository: row.repository,
        owner: row.owner,
        repoName: row.repo_name,
        prNumber: row.pr_number,
        prState: row.pr_state,
        headSha: row.head_sha,
        status: row.status,
        coverageStatus: row.coverage_status,
        conclusion: row.conclusion,
        model: row.model,
        checkRunId: row.check_run_id !== null ? Number(row.check_run_id) : null,
        filesReceived: row.files_received,
        filesReviewed: row.files_reviewed,
        filesExcludedByPolicy: row.files_excluded_by_policy,
        filesSkippedByLimits: row.files_skipped_by_limits,
        filesTruncated: row.files_truncated,
        unparseableFiles: row.unparseable_files,
        hitFileListingCap: row.hit_file_listing_cap,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        totalTokens: row.total_tokens,
        estimatedCostUsd: row.estimated_cost_usd,
        filteredFindingsCount: row.filtered_findings_count,
        revalidatedUnanchoredCount: row.revalidated_unanchored_count,
        conflictFindingsCount: row.conflict_findings_count,
        findingsCount: findingsRows.length,
        anchoredCount,
        unanchoredCount,
        severityCounts,
        errorCode: row.error_code,
        safeErrorMessage: row.safe_error_message,
        findingsPersistedAt: toNullableIsoString(row.findings_persisted_at),
        checkRunCompletedAt: toNullableIsoString(row.check_run_completed_at),
        startedAt: toIsoString(row.started_at),
        completedAt: toNullableIsoString(row.completed_at),
      },
      findings: findingsRows.map(({ id: _id, ...rest }) => rest),
      agentRuns: agentRows.map((a) => ({
        agentId: a.agentId,
        promptVersion: a.promptVersion,
        model: a.model,
        status: a.status,
        attemptCount: a.attemptCount,
        findingsCount: a.findingsCount,
        totalTokens: a.totalTokens,
        errorCode: a.errorCode,
        safeMessage: a.safeMessage,
      })),
    };
  }
}
