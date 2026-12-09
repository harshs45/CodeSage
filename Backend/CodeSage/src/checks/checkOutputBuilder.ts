import { formatResultStateLine } from '../logging/reviewLogger';
import {
  CheckAnnotationInput,
  CheckAnnotationLevel,
  CheckRunConclusion,
  CheckRunOutputPayload,
  ReviewFinding,
  ReviewResult,
  Severity,
} from '../types';
import {
  fenceCode,
  inlineCode,
  sanitizeAnnotationText,
  sanitizeMarkdownText,
  truncateWithMarker,
} from './githubText';

export const REVIEW_COMPLETE_TITLE_PREFIX = 'REVIEW COMPLETE';
export const REVIEW_FAILED_TITLE_PREFIX = 'REVIEW FAILED';
export const SKIPPED_BUSY_TITLE = 'Review skipped: server busy';
export const INTERRUPTED_SHUTDOWN_TITLE = 'Review interrupted by server shutdown';
export const PREVIOUS_INTERRUPTED_TITLE = 'Previous review attempt was interrupted';
export const SUPERSEDED_TITLE_PREFIX = 'Review superseded';

export const ANNOTATION_BATCH_SIZE = 50;
export const MAX_CHECK_TITLE_LENGTH = 100;
export const MAX_CHECK_SUMMARY_LENGTH = 60000;
export const MAX_CHECK_TEXT_LENGTH = 60000;
export const MAX_ANNOTATION_TITLE_LENGTH = 255;
export const MAX_ANNOTATION_MESSAGE_LENGTH = 4000;

const CHECK_FOOTER =
  'AI-generated review. It can be wrong or incomplete; verify before acting.';

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export interface ConclusionOptions {
  superseded?: boolean;
  interrupted?: boolean;
  skipped?: boolean;
  partialPublishing?: boolean;
}

export interface BuildCheckOutputContext {
  headSha: string;
  model: string;
  durationMs: number;
  maxAnnotations?: number;
  partialPublishing?: {
    posted: number;
    total: number;
    reason: string;
  };
}

export function hasCriticalFinding(result: ReviewResult): boolean {
  if (result.status !== 'success') {
    return false;
  }
  return (
    result.findings.some((f) => f.severity === 'critical') ||
    result.unanchored.some((f) => f.severity === 'critical')
  );
}

/**
 * Pure conclusion policy (fail-closed for incomplete or unsuccessful reviews):
 * - `cancelled` when superseded by a newer commit (blocks stale SHA; new commit gets a fresh run)
 * - `failure` when `interrupted`, `skipped`, `partialPublishing`, `result.status === 'failed'`,
 *   `coverage.status !== 'FULL'`, or at least one `critical` finding exists
 * - `success` when a completed `FULL` coverage review has zero findings
 * - `neutral` when a completed `FULL` coverage review has only non-critical findings
 */
export function conclusionFor(
  result: ReviewResult,
  options?: ConclusionOptions
): CheckRunConclusion {
  if (options?.superseded) {
    return 'cancelled';
  }
  if (options?.interrupted || options?.skipped || options?.partialPublishing) {
    return 'failure';
  }
  if (result.status === 'failed') {
    return 'failure';
  }
  if (hasCriticalFinding(result) || result.coverage.status !== 'FULL') {
    return 'failure';
  }
  const totalFindings = result.findings.length + result.unanchored.length;
  if (totalFindings === 0) {
    return 'success';
  }
  return 'neutral';
}

export function annotationLevelFor(severity: Severity): CheckAnnotationLevel {
  if (severity === 'critical' || severity === 'high') {
    return 'failure';
  }
  if (severity === 'medium') {
    return 'warning';
  }
  return 'notice';
}

export function sortFindingsDeterministically(findings: ReviewFinding[]): ReviewFinding[] {
  return [...findings].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const fileDiff = a.filename.localeCompare(b.filename, 'en');
    if (fileDiff !== 0) return fileDiff;
    const lineDiff = (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER);
    if (lineDiff !== 0) return lineDiff;
    const catDiff = a.category.localeCompare(b.category, 'en');
    if (catDiff !== 0) return catDiff;
    return a.message.localeCompare(b.message, 'en');
  });
}

export function batchAnnotations(
  annotations: CheckAnnotationInput[],
  batchSize = ANNOTATION_BATCH_SIZE
): CheckAnnotationInput[][] {
  const safeSize = Math.max(1, Math.min(ANNOTATION_BATCH_SIZE, batchSize));
  const batches: CheckAnnotationInput[][] = [];
  for (let i = 0; i < annotations.length; i += safeSize) {
    batches.push(annotations.slice(i, i + safeSize));
  }
  return batches;
}

function looksLikeCode(suggestion: string): boolean {
  return (
    suggestion.includes('\n') ||
    /[;{}]|=>|\b(?:const|let|var|function|return|SELECT|INSERT|UPDATE|DELETE|if\s*\(|def\s+)\b/.test(
      suggestion
    )
  );
}

function formatSuggestionMarkdown(suggestion: string): string {
  if (looksLikeCode(suggestion)) {
    return fenceCode(suggestion, '', 2000);
  }
  return sanitizeMarkdownText(suggestion, 2000);
}

function joinSectionsWithinLimit(
  essentialHeader: string[],
  optionalBlocks: string[],
  footer: string,
  maxLength: number
): string {
  const headerText = essentialHeader.join('\n');
  const footerText = footer ? `\n\n${footer}` : '';
  const notice = '\n\n... [output truncated to fit GitHub Check Run limits]';

  let body = headerText;
  let truncated = false;

  for (const block of optionalBlocks) {
    const candidate = `${body}\n\n${block}`;
    if (candidate.length + footerText.length + notice.length > maxLength) {
      truncated = true;
      break;
    }
    body = candidate;
  }

  if (truncated) {
    const candidateWithNotice = `${body}${notice}${footerText}`;
    if (candidateWithNotice.length <= maxLength) {
      return candidateWithNotice;
    }
  }

  const finalFull = `${body}${footerText}`;
  if (finalFull.length <= maxLength) {
    return finalFull;
  }

  return truncateWithMarker(finalFull, maxLength);
}

function conclusionMeaningText(
  conclusion: CheckRunConclusion,
  context: { isPartial: boolean; hasCritical: boolean; isPartialPublishing: boolean }
): string {
  if (conclusion === 'failure') {
    if (context.hasCritical) {
      const partialNote = context.isPartial ? ' (partial coverage)' : '';
      return `Critical findings detected${partialNote}: one or more critical issues must be resolved before merging when this check is required by GitHub branch protection or rulesets.`;
    }
    if (context.isPartial) {
      return 'Incomplete review (partial coverage): CodeSage could not verify all changes completely, so this check concluded with failure.';
    }
    if (context.isPartialPublishing) {
      return 'Incomplete Check Run publishing: not all inline annotations could be posted, so this check concluded with failure.';
    }
    return 'Review did not complete successfully.';
  }
  if (conclusion === 'success') {
    return 'Clean review: full coverage with zero findings.';
  }
  return 'Advisory check: full coverage completed with non-critical findings only.';
}

function formatAgentAttributionTag(finding: ReviewFinding): string {
  const uniqueAgents =
    finding.sources && finding.sources.length > 1
      ? Array.from(new Set(finding.sources.map((s) => s.agentId)))
      : finding.agentId
        ? [finding.agentId]
        : [];
  if (uniqueAgents.length === 0) {
    return finding.hasConflict ? ' [conflict]' : '';
  }
  const conflictSuffix = finding.hasConflict ? ' [conflict]' : '';
  return ` [${sanitizeMarkdownText(uniqueAgents.join('+'), 60)}]${conflictSuffix}`;
}

function buildAnnotationFromFinding(finding: ReviewFinding): CheckAnnotationInput | null {
  if (finding.line === null || !Number.isInteger(finding.line) || finding.line < 1) {
    return null;
  }
  const safePath = sanitizeAnnotationText(finding.filename, 500);
  const agentTag = formatAgentAttributionTag(finding);
  const title = sanitizeAnnotationText(
    `[${finding.severity.toUpperCase()}] ${finding.category}${agentTag} (confidence: ${finding.confidence})`,
    MAX_ANNOTATION_TITLE_LENGTH
  );
  const message = sanitizeAnnotationText(
    `${finding.message} | Suggestion: ${finding.suggestion}`,
    MAX_ANNOTATION_MESSAGE_LENGTH
  );

  return {
    path: safePath,
    start_line: finding.line,
    end_line: finding.line,
    annotation_level: annotationLevelFor(finding.severity),
    title,
    message,
  };
}

export function buildCheckOutput(
  result: ReviewResult,
  context: BuildCheckOutputContext
): CheckRunOutputPayload {
  const shortSha = sanitizeMarkdownText(context.headSha.slice(0, 7) || 'unknown', 20);
  const safeModel = sanitizeMarkdownText(context.model, 120);
  const durationSec = (Math.max(0, context.durationMs) / 1000).toFixed(1);

  if (result.status === 'failed') {
    const rawTitle = formatResultStateLine(result);
    const title = sanitizeAnnotationText(rawTitle, MAX_CHECK_TITLE_LENGTH);
    const summary = joinSectionsWithinLimit(
      [
        `**${sanitizeMarkdownText(rawTitle, 300)}**`,
        '',
        'This pull request was **not successfully reviewed**. Do not treat this result as a clean review.',
        '',
        `- **Conclusion:** \`failure\` (review failed; retry or redeliver before merging)`,
        `- **Head SHA:** \`${shortSha}\``,
        `- **Model:** \`${safeModel}\``,
        `- **Duration:** ${durationSec}s`,
        `- **Error code:** \`${sanitizeMarkdownText(result.errorCode, 80)}\``,
        `- **Reason:** ${sanitizeMarkdownText(result.safeMessage, 500)}`,
        '',
        'Retry by pushing a new commit or using GitHub App **Redeliver**.',
      ],
      [],
      CHECK_FOOTER,
      MAX_CHECK_SUMMARY_LENGTH
    );

    return {
      title,
      summary,
      text: '',
      annotations: [],
      conclusion: conclusionFor(result),
      notAnnotated: 0,
    };
  }

  const maxAnnotations = Math.max(0, context.maxAnnotations ?? 200);
  const sortedAnchored = sortFindingsDeterministically(result.findings);
  const allCandidateAnnotations: CheckAnnotationInput[] = [];
  for (const finding of sortedAnchored) {
    const ann = buildAnnotationFromFinding(finding);
    if (ann) {
      allCandidateAnnotations.push(ann);
    }
  }

  const annotations = allCandidateAnnotations.slice(0, maxAnnotations);
  const cappedOut = Math.max(0, allCandidateAnnotations.length - annotations.length);
  const isPartialPublishing = Boolean(context.partialPublishing);
  const postedAnnotations = context.partialPublishing
    ? context.partialPublishing.posted
    : annotations.length;
  const notAnnotated = context.partialPublishing
    ? Math.max(0, allCandidateAnnotations.length - context.partialPublishing.posted)
    : cappedOut;

  const conclusion = conclusionFor(result, {
    partialPublishing: isPartialPublishing,
  });

  const rawTitle = formatResultStateLine(result);
  const title = sanitizeAnnotationText(rawTitle, MAX_CHECK_TITLE_LENGTH);

  const severityCounts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const f of result.findings) {
    severityCounts[f.severity]++;
  }
  for (const f of result.unanchored) {
    severityCounts[f.severity]++;
  }

  const coverageReasonText =
    result.coverage.reasons.length > 0
      ? result.coverage.reasons.map((r) => sanitizeMarkdownText(r, 200)).join('; ')
      : 'All reviewable files included completely.';

  // Summary order strictly follows Section 8.3 (essential status/coverage/counts first).
  const summaryEssential: string[] = [
    `**${sanitizeMarkdownText(rawTitle, 300)}**`,
    '',
    conclusionMeaningText(conclusion, {
      isPartial: result.coverage.status === 'PARTIAL',
      hasCritical: severityCounts.critical > 0,
      isPartialPublishing,
    }),
  ];

  if (context.partialPublishing) {
    summaryEssential.push(
      '',
      `**Partial annotation publishing notice:** Posted **${context.partialPublishing.posted}** of **${context.partialPublishing.total}** inline annotations (${allCandidateAnnotations.length - context.partialPublishing.posted} not posted). Reason: ${sanitizeMarkdownText(context.partialPublishing.reason, 300)}`
    );
  }

  summaryEssential.push(
    '',
    `- **Coverage:** **${result.coverage.status}** (${coverageReasonText})`,
    `- **Head SHA:** \`${shortSha}\` | **Model:** \`${safeModel}\` | **Duration:** ${durationSec}s`,
    `- **Files:** received=${result.coverage.filesReceived}, reviewed=${result.coverage.filesReviewed}, excluded=${result.coverage.filesExcludedByPolicy}, skipped_by_limits=${result.coverage.filesSkippedByLimits}, truncated=${result.coverage.filesTruncated}, unparseable=${result.coverage.unparseableFiles}`,
    `- **Findings by severity:** critical=${severityCounts.critical}, high=${severityCounts.high}, medium=${severityCounts.medium}, low=${severityCounts.low}, info=${severityCounts.info}`,
    `- **Locations:** anchored=${result.findings.length}, unanchored=${result.unanchored.length}, posted_annotations=${postedAnnotations}, not_posted_annotations=${notAnnotated}`
  );

  const summaryOptional: string[] = [];

  if (sortedAnchored.length > 0) {
    const topItems = sortedAnchored.slice(0, 15).map((f, idx) => {
      const loc = `${inlineCode(f.filename)}:${f.line ?? 'unanchored'}`;
      const agentTag = formatAgentAttributionTag(f);
      const conflictNote =
        f.hasConflict && f.conflictNote
          ? ` (${sanitizeMarkdownText(f.conflictNote, 180)})`
          : '';
      return `${idx + 1}. **[${f.severity.toUpperCase()}]** [${f.category}]${agentTag} (confidence: ${f.confidence}) ${loc} — ${sanitizeMarkdownText(f.message, 300)}${conflictNote}`;
    });
    summaryOptional.push(`### Top Anchored Findings\n${topItems.join('\n')}`);
  }

  if (result.unanchored.length > 0) {
    const sortedUnanchored = sortFindingsDeterministically(result.unanchored);
    const unanchoredItems = sortedUnanchored.map((f, idx) => {
      const lineHint = f.line !== null ? ` (reported line ${f.line}, not mapped to an added line)` : ' (not mapped to a changed line)';
      const agentTag = formatAgentAttributionTag(f);
      return `${idx + 1}. **[${f.severity.toUpperCase()}]** [${f.category}]${agentTag} (confidence: ${f.confidence}) ${inlineCode(f.filename)}${lineHint} — ${sanitizeMarkdownText(f.message, 400)}`;
    });
    summaryOptional.push(
      `### Unanchored Findings (Not Mapped to a Changed Line)\n${unanchoredItems.join('\n')}`
    );
  }

  if (result.agentReports && result.agentReports.length > 0) {
    const agentLines = result.agentReports.map((report) => {
      const version = sanitizeMarkdownText(report.promptVersion, 40);
      if (report.status === 'succeeded') {
        return `- \`${report.agentId}\` (\`${version}\`): **succeeded** — ${report.findingsCount} finding(s), ${report.filesRouted} file(s), ${report.batchesExecuted} batch(es)`;
      }
      if (report.status === 'failed') {
        return `- \`${report.agentId}\` (\`${version}\`): **FAILED** (${sanitizeMarkdownText(report.errorCode ?? 'ERROR', 40)}: ${sanitizeMarkdownText(report.safeMessage ?? 'Agent failed', 150)})`;
      }
      if (report.status === 'budget_skipped') {
        return `- \`${report.agentId}\` (\`${version}\`): **skipped (budget)** — estimated ${report.estimatedTokens} tokens across ${report.filesRouted} file(s)`;
      }
      if (report.status === 'not_applicable') {
        return `- \`${report.agentId}\` (\`${version}\`): **not applicable** — 0 relevant files`;
      }
      return `- \`${report.agentId}\` (\`${version}\`): **aborted**`;
    });
    if (result.budget) {
      const concurrencyNote =
        result.budget.maxConcurrentModelCallsObserved !== undefined
          ? `, max concurrent=${result.budget.maxConcurrentModelCallsObserved}/${result.budget.maxConcurrentModelCallsLimit ?? '?'}`
          : '';
      agentLines.push(
        `- **Budget:** consumed ${result.budget.tokensConsumed}/${result.budget.tokenCap} tokens (pre-dispatch est=${result.budget.estimatedTokensBeforeDispatch}, est. cost=\$${result.budget.estimatedCostUsd.toFixed(4)}${concurrencyNote})`
      );
    }
    summaryOptional.push(`### Specialist Agents\n${agentLines.join('\n')}`);
  }

  if (result.skippedFiles.length > 0) {
    const skippedItems = result.skippedFiles.map(
      (s) => `- ${inlineCode(s.filename)} [${s.stage}]: ${sanitizeMarkdownText(s.reason, 200)}`
    );
    summaryOptional.push(`### Skipped & Excluded Files\n${skippedItems.join('\n')}`);
  }

  const summary = joinSectionsWithinLimit(
    summaryEssential,
    summaryOptional,
    CHECK_FOOTER,
    MAX_CHECK_SUMMARY_LENGTH
  );

  // Full grouped findings go into `output.text` (Section 8.5).
  const textBlocks: string[] = [];
  const allFindings = [...sortedAnchored, ...sortFindingsDeterministically(result.unanchored)];
  const anchoredSet = new Set(sortedAnchored);

  for (const sev of SEVERITY_ORDER) {
    const group = allFindings.filter((f) => f.severity === sev);
    if (group.length === 0) continue;

    textBlocks.push(`### ${sev.toUpperCase()} (${group.length})`);
    for (const f of group) {
      const isAnchored = anchoredSet.has(f) && f.line !== null;
      const locLabel = isAnchored ? `line ${f.line}` : 'unanchored';
      const agentTag = f.agentId ? ` [${sanitizeMarkdownText(f.agentId, 30)}]` : '';
      const entry = [
        `- **[${f.severity.toUpperCase()}]** [${f.category}]${agentTag} (confidence: ${f.confidence}) — ${inlineCode(f.filename)} (${locLabel})`,
        `  - **Explanation:** ${sanitizeMarkdownText(f.message, 1500)}`,
        `  - **Suggestion:** ${formatSuggestionMarkdown(f.suggestion)}`,
      ].join('\n');
      textBlocks.push(entry);
    }
  }

  const text =
    textBlocks.length > 0
      ? joinSectionsWithinLimit(
          [`## Detailed Findings (${allFindings.length} total)`],
          textBlocks,
          CHECK_FOOTER,
          MAX_CHECK_TEXT_LENGTH
        )
      : '';

  return {
    title,
    summary,
    text,
    annotations,
    conclusion,
    notAnnotated,
  };
}

export function buildSupersededCheckOutput(params: {
  oldSha: string;
  newerSha: string;
}): CheckRunOutputPayload {
  const oldShort = sanitizeMarkdownText(params.oldSha.slice(0, 7) || 'unknown', 20);
  const newShort = sanitizeMarkdownText(params.newerSha.slice(0, 7) || 'unknown', 20);
  return {
    title: sanitizeAnnotationText(
      `${SUPERSEDED_TITLE_PREFIX} by ${newShort}`,
      MAX_CHECK_TITLE_LENGTH
    ),
    summary: [
      `**Review superseded by newer commit \`${newShort}\`**`,
      '',
      `This check for commit \`${oldShort}\` is no longer current because a newer commit (\`${newShort}\`) arrived on this pull request.`,
      '',
      CHECK_FOOTER,
    ].join('\n'),
    text: '',
    annotations: [],
    conclusion: 'cancelled',
    notAnnotated: 0,
  };
}

export function buildInterruptedCheckOutput(reason: string): CheckRunOutputPayload {
  return {
    title: INTERRUPTED_SHUTDOWN_TITLE,
    summary: [
      `**${INTERRUPTED_SHUTDOWN_TITLE}**`,
      '',
      `The review did not finish: ${sanitizeMarkdownText(reason, 300)}.`,
      '',
      'Push a new commit or use GitHub App **Redeliver** to retry.',
      '',
      CHECK_FOOTER,
    ].join('\n'),
    text: '',
    annotations: [],
    conclusion: 'failure',
    notAnnotated: 0,
  };
}

export function buildSkippedBusyCheckOutput(): CheckRunOutputPayload {
  return {
    title: SKIPPED_BUSY_TITLE,
    summary: [
      `**${SKIPPED_BUSY_TITLE}**`,
      '',
      'The review server was at capacity when this webhook arrived, so this commit was not reviewed.',
      '',
      'Push a new commit or use GitHub App **Redeliver** to retry.',
      '',
      CHECK_FOOTER,
    ].join('\n'),
    text: '',
    annotations: [],
    conclusion: 'failure',
    notAnnotated: 0,
  };
}

export function buildPartialPublishingCheckOutput(
  baseOutput: CheckRunOutputPayload,
  result: ReviewResult,
  context: BuildCheckOutputContext & {
    partialPublishing: { posted: number; total: number; reason: string };
  }
): CheckRunOutputPayload {
  const rebuilt = buildCheckOutput(result, context);
  return {
    ...rebuilt,
    annotations: baseOutput.annotations,
    conclusion: rebuilt.conclusion,
  };
}
