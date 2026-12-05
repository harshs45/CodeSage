import { ReviewFinding, ReviewResult, Severity } from '../types';
import { sanitizeMultiLine, sanitizeSingleLine } from '../sanitizer';

export interface ReviewLogContext {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  deliveryId: string;
  durationMs: number;
  superseded?: boolean;
  supersededBySha?: string;
}

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

function countSeverities(findings: ReviewFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };
  for (const finding of findings) {
    counts[finding.severity]++;
  }
  return counts;
}

export function formatResultStateLine(result: ReviewResult): string {
  if (result.status === 'failed') {
    return `REVIEW FAILED: ${sanitizeSingleLine(result.safeMessage, 300)}`;
  }
  const totalCount = result.findings.length;
  if (result.coverage.status === 'PARTIAL') {
    return `REVIEW COMPLETE: ${totalCount} findings (PARTIAL COVERAGE)`;
  }
  return `REVIEW COMPLETE: ${totalCount} findings`;
}

export function formatReviewLogBlock(result: ReviewResult, ctx: ReviewLogContext): string {
  const repoFullName = `${sanitizeSingleLine(ctx.owner, 100)}/${sanitizeSingleLine(ctx.repo, 100)}`;
  const sha = sanitizeSingleLine(ctx.headSha, 40);
  const delivery = sanitizeSingleLine(ctx.deliveryId, 80);
  const durationSec = (ctx.durationMs / 1000).toFixed(1);
  const resultStateLine = formatResultStateLine(result);

  const lines: string[] = [];
  lines.push('================ CODE SAGE REVIEW ================');
  lines.push('');

  if (result.status === 'failed') {
    lines.push('Status: FAILED');
    lines.push(`Outcome: ${resultStateLine}`);
    lines.push(`Repository: ${repoFullName}`);
    lines.push(`PR Number: ${ctx.pullNumber}`);
    lines.push(`Head SHA: ${sha}`);
    lines.push(`Delivery: ${delivery}`);
    lines.push(`Duration: ${durationSec}s`);
    if (ctx.superseded) {
      lines.push(
        `Superseded: YES (newer SHA: ${sanitizeSingleLine(ctx.supersededBySha ?? 'unknown', 40)})`
      );
    }
    lines.push('');
    lines.push(`Error code: ${sanitizeSingleLine(result.errorCode, 80)}`);
    lines.push(`Reason: ${sanitizeSingleLine(result.safeMessage, 300)}`);
    lines.push('');
    lines.push('This PR was not successfully reviewed.');
    lines.push('===================================================');
    return lines.join('\n');
  }

  const allCounts = countSeverities(result.findings);
  lines.push('Status: SUCCESS');
  lines.push(`Outcome: ${resultStateLine}`);
  lines.push(`Repository: ${repoFullName}`);
  lines.push(`PR Number: ${ctx.pullNumber}`);
  lines.push(`Head SHA: ${sanitizeSingleLine(result.headSha, 40)}`);
  lines.push(`Delivery: ${delivery}`);
  lines.push(`Model: ${sanitizeSingleLine(result.model, 120)}`);
  lines.push(`Duration: ${durationSec}s`);
  if (result.usage) {
    lines.push(
      `Tokens: prompt=${result.usage.promptTokens}, completion=${result.usage.completionTokens}, total=${result.usage.totalTokens}`
    );
  }
  if (ctx.superseded) {
    lines.push(
      `Superseded: YES (newer SHA: ${sanitizeSingleLine(ctx.supersededBySha ?? 'unknown', 40)})`
    );
  }
  lines.push('');
  lines.push(`Files received: ${result.coverage.filesReceived}`);
  lines.push(`Files reviewed: ${result.coverage.filesReviewed}`);
  lines.push(`Files excluded by policy: ${result.coverage.filesExcludedByPolicy}`);
  lines.push(`Files skipped due to limits: ${result.coverage.filesSkippedByLimits}`);
  lines.push(`Files truncated: ${result.coverage.filesTruncated}`);
  lines.push(`Unparseable files: ${result.coverage.unparseableFiles}`);
  lines.push(`Coverage: ${result.coverage.status}`);
  if (result.coverage.batchesExecuted !== undefined) {
    lines.push(
      `Batches: ${result.coverage.batchesExecuted} executed (${result.coverage.batchesPlanned ?? result.coverage.batchesExecuted} planned)`
    );
  }
  if (result.coverage.reasons.length > 0) {
    lines.push(
      `Coverage notes: ${result.coverage.reasons.map((r) => sanitizeSingleLine(r, 200)).join('; ')}`
    );
  }
  if (result.budget) {
    const concurrencyNote =
      result.budget.maxConcurrentModelCallsObserved !== undefined
        ? `, maxConcurrentCalls=${result.budget.maxConcurrentModelCallsObserved}/${result.budget.maxConcurrentModelCallsLimit ?? '?'}`
        : '';
    lines.push(
      `Budget: tokens=${result.budget.tokensConsumed}/${result.budget.tokenCap} (est=${result.budget.estimatedTokensBeforeDispatch}), cost=$${result.budget.estimatedCostUsd.toFixed(4)}${concurrencyNote}`
    );
  }
  if (result.agentReports && result.agentReports.length > 0) {
    const summaryAgents = result.agentReports
      .map(
        (r) =>
          `${sanitizeSingleLine(r.agentId, 30)}(${sanitizeSingleLine(r.promptVersion, 40)})=${r.status}${r.status === 'failed' && r.errorCode ? `:${sanitizeSingleLine(r.errorCode, 30)}` : ''}`
      )
      .join(', ');
    lines.push(`Agents: ${summaryAgents}`);
  }
  lines.push('');

  for (const sev of SEVERITY_ORDER) {
    const label = sev.charAt(0).toUpperCase() + sev.slice(1);
    lines.push(`${label}: ${allCounts[sev]}`);
  }
  lines.push(`Unanchored findings: ${result.unanchored.length}`);

  if (result.findings.length > 0) {
    lines.push('');
    lines.push('Findings:');
    result.findings.forEach((f, idx) => {
      lines.push(
        `${idx + 1}. [${f.severity.toUpperCase()}] [${f.category}] [confidence: ${f.confidence}]`
      );
      lines.push(`   File: ${sanitizeSingleLine(f.filename, 300)}`);
      lines.push(`   Line: ${f.line !== null ? f.line : 'null'}`);
      lines.push(`   Explanation: ${sanitizeMultiLine(f.message, 1000)}`);
      lines.push(`   Suggestion: ${sanitizeMultiLine(f.suggestion, 1000)}`);
    });
  }

  if (result.unanchored.length > 0) {
    lines.push('');
    lines.push('Unanchored findings (could not be mapped to an added line):');
    result.unanchored.forEach((f, idx) => {
      lines.push(
        `${idx + 1}. [${f.severity.toUpperCase()}] [${f.category}] [confidence: ${f.confidence}]`
      );
      lines.push(`   File: ${sanitizeSingleLine(f.filename, 300)}`);
      lines.push(`   Reported Line: ${f.line !== null ? f.line : 'null'}`);
      lines.push(`   Explanation: ${sanitizeMultiLine(f.message, 1000)}`);
      lines.push(`   Suggestion: ${sanitizeMultiLine(f.suggestion, 1000)}`);
    });
  }

  const excludedPolicy = result.skippedFiles.filter((s) => s.stage === 'policy');
  const skippedOther = result.skippedFiles.filter((s) => s.stage !== 'policy');

  if (excludedPolicy.length > 0) {
    lines.push('');
    lines.push('Excluded files:');
    for (const item of excludedPolicy) {
      lines.push(
        `- ${sanitizeSingleLine(item.filename, 300)}: ${sanitizeSingleLine(item.reason, 200)}`
      );
    }
  }

  if (skippedOther.length > 0) {
    lines.push('');
    lines.push('Skipped or unparseable files:');
    for (const item of skippedOther) {
      lines.push(
        `- ${sanitizeSingleLine(item.filename, 300)} [${item.stage}]: ${sanitizeSingleLine(item.reason, 200)}`
      );
    }
  }

  lines.push('');
  lines.push('===================================================');
  return lines.join('\n');
}
