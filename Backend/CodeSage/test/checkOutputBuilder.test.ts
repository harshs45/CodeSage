import test from 'node:test';
import assert from 'node:assert/strict';
import {
  annotationLevelFor,
  batchAnnotations,
  buildCheckOutput,
  buildInterruptedCheckOutput,
  buildPartialPublishingCheckOutput,
  buildSkippedBusyCheckOutput,
  buildSupersededCheckOutput,
  conclusionFor,
  MAX_CHECK_SUMMARY_LENGTH,
  MAX_CHECK_TEXT_LENGTH,
  REVIEW_COMPLETE_TITLE_PREFIX,
  REVIEW_FAILED_TITLE_PREFIX,
} from '../src/checks/checkOutputBuilder';
import { ReviewFinding, ReviewResult } from '../src/types';

function makeCoverage(status: 'FULL' | 'PARTIAL', overrides: Record<string, unknown> = {}) {
  return {
    status,
    filesReceived: 2,
    filesReviewed: 2,
    filesExcludedByPolicy: 0,
    filesSkippedByLimits: status === 'PARTIAL' ? 1 : 0,
    filesTruncated: 0,
    unparseableFiles: 0,
    hitFileListingCap: false,
    reasons: status === 'PARTIAL' ? ['1 file skipped due to limits'] : [],
    ...overrides,
  };
}

function makeFinding(overrides: Partial<ReviewFinding> = {}): ReviewFinding {
  return {
    severity: 'medium',
    category: 'bug',
    filename: 'src/app.ts',
    line: 10,
    message: 'Null dereference risk',
    suggestion: 'Check for null before reading property.',
    confidence: 'high',
    ...overrides,
  };
}

test('conclusionFor returns failure on critical/incomplete/failed reviews, cancelled on superseded, and success/neutral only on complete valid reviews', () => {
  const cleanFull: ReviewResult = {
    status: 'success',
    headSha: 'abc1234',
    findings: [],
    unanchored: [],
    skippedFiles: [],
    coverage: makeCoverage('FULL'),
    model: 'm',
  };
  assert.equal(conclusionFor(cleanFull), 'success');

  const withCriticalAnchored: ReviewResult = {
    ...cleanFull,
    findings: [makeFinding({ severity: 'critical' })],
  };
  assert.equal(conclusionFor(withCriticalAnchored), 'failure');

  const withCriticalUnanchored: ReviewResult = {
    ...cleanFull,
    unanchored: [makeFinding({ line: null, severity: 'critical' })],
  };
  assert.equal(conclusionFor(withCriticalUnanchored), 'failure');

  const withCriticalPartial: ReviewResult = {
    ...cleanFull,
    findings: [makeFinding({ severity: 'critical' })],
    coverage: makeCoverage('PARTIAL'),
  };
  assert.equal(conclusionFor(withCriticalPartial), 'failure');
  assert.equal(conclusionFor(withCriticalAnchored, { partialPublishing: true }), 'failure');

  const withNonCriticalFindings: ReviewResult = {
    ...cleanFull,
    findings: [
      makeFinding({ severity: 'high' }),
      makeFinding({ severity: 'medium' }),
      makeFinding({ severity: 'low' }),
      makeFinding({ severity: 'info' }),
    ],
  };
  assert.equal(conclusionFor(withNonCriticalFindings), 'neutral');

  const withUnanchoredOnly: ReviewResult = {
    ...cleanFull,
    unanchored: [makeFinding({ line: null, severity: 'low' })],
  };
  assert.equal(conclusionFor(withUnanchoredOnly), 'neutral');

  // Partial coverage (zero findings or non-critical findings) must NOT silently pass as neutral/success
  const cleanPartial: ReviewResult = {
    ...cleanFull,
    coverage: makeCoverage('PARTIAL'),
  };
  assert.equal(conclusionFor(cleanPartial), 'failure');

  const nonCriticalPartial: ReviewResult = {
    ...withNonCriticalFindings,
    coverage: makeCoverage('PARTIAL'),
  };
  assert.equal(conclusionFor(nonCriticalPartial), 'failure');

  const failed: ReviewResult = {
    status: 'failed',
    errorCode: 'PROVIDER_ERROR',
    safeMessage: 'Groq server error (HTTP 503).',
  };
  assert.equal(conclusionFor(failed), 'failure');

  assert.equal(conclusionFor(withCriticalAnchored, { superseded: true }), 'cancelled');
  assert.equal(conclusionFor(cleanFull, { interrupted: true }), 'failure');
  assert.equal(conclusionFor(cleanFull, { skipped: true }), 'failure');
  assert.equal(conclusionFor(cleanFull, { partialPublishing: true }), 'failure');
});

test('annotationLevelFor maps severities consistently', () => {
  assert.equal(annotationLevelFor('critical'), 'failure');
  assert.equal(annotationLevelFor('high'), 'failure');
  assert.equal(annotationLevelFor('medium'), 'warning');
  assert.equal(annotationLevelFor('low'), 'notice');
  assert.equal(annotationLevelFor('info'), 'notice');
});

test('buildCheckOutput sorts deterministically, separates unanchored, uses fenceCode for code suggestions, and neutralizes untrusted text', () => {
  const result: ReviewResult = {
    status: 'success',
    headSha: '1234567890abcdef',
    findings: [
      makeFinding({
        severity: 'low',
        category: 'maintainability',
        filename: 'src/z.ts',
        line: 30,
        message: 'Ping @harshs45 <img src="x"> https://evil.test',
        suggestion: 'const safe = true;\nreturn safe;',
        confidence: 'low',
      }),
      makeFinding({
        severity: 'critical',
        category: 'security',
        filename: 'src/a.ts',
        line: 5,
        message: 'SQL injection',
        suggestion: 'db.query("SELECT * FROM t WHERE id = $1", [id]);',
        confidence: 'high',
      }),
    ],
    unanchored: [
      makeFinding({
        severity: 'high',
        category: 'logic',
        filename: 'src/b.ts',
        line: null,
        message: 'Unanchored concern',
        suggestion: 'Review control flow.',
        confidence: 'medium',
      }),
    ],
    skippedFiles: [{ filename: 'package-lock.json', stage: 'policy', reason: 'lockfile' }],
    coverage: makeCoverage('FULL'),
    model: 'openai/gpt-oss-120b',
  };

  const out = buildCheckOutput(result, {
    headSha: '1234567890abcdef',
    model: 'openai/gpt-oss-120b',
    durationMs: 2500,
    maxAnnotations: 200,
  });

  assert.equal(out.conclusion, 'failure');
  assert.ok(out.summary.includes('Critical findings detected'));
  assert.ok(out.title.startsWith(REVIEW_COMPLETE_TITLE_PREFIX));
  assert.equal(out.annotations.length, 2);
  assert.equal(out.annotations[0].path, 'src/a.ts');
  assert.equal(out.annotations[0].annotation_level, 'failure');
  assert.equal(out.annotations[1].path, 'src/z.ts');
  assert.equal(out.annotations[1].annotation_level, 'notice');
  assert.ok(!/@harshs45/.test(out.summary));
  assert.ok(!/@harshs45/.test(out.text));
  assert.ok(!/<img/i.test(out.summary));
  assert.ok(!/https:\/\//i.test(out.summary));
  assert.ok(out.summary.includes('Unanchored Findings'));
  assert.ok(out.text.includes('```'));
  assert.ok(out.summary.includes('AI-generated review.'));
});

test('buildCheckOutput handles failed, partial coverage, superseded, interrupted, skipped, and batch boundaries (0,1,49,50,51,120,>cap)', () => {
  const failedOut = buildCheckOutput(
    {
      status: 'failed',
      errorCode: 'MODEL_NOT_FOUND',
      safeMessage: 'Configured model unavailable',
    },
    { headSha: 'abcdef123', model: 'bad', durationMs: 500 }
  );
  assert.equal(failedOut.conclusion, 'failure');
  assert.ok(failedOut.title.startsWith(REVIEW_FAILED_TITLE_PREFIX));
  assert.ok(!failedOut.summary.includes('Findings by severity'));

  const partialZero = buildCheckOutput(
    {
      status: 'success',
      headSha: 'abcdef123',
      findings: [],
      unanchored: [],
      skippedFiles: [{ filename: 'big.ts', stage: 'limit', reason: 'too big' }],
      coverage: makeCoverage('PARTIAL'),
      model: 'm',
    },
    { headSha: 'abcdef123', model: 'm', durationMs: 500 }
  );
  assert.equal(partialZero.conclusion, 'failure');
  assert.ok(partialZero.title.includes('(PARTIAL COVERAGE)'));

  for (const count of [0, 1, 49, 50, 51, 120, 225]) {
    const findings: ReviewFinding[] = Array.from({ length: count }, (_, idx) =>
      makeFinding({ line: idx + 1, message: `Issue ${idx + 1}: ${'x'.repeat(250)}` })
    );
    const out = buildCheckOutput(
      {
        status: 'success',
        headSha: 'abcdef123',
        findings,
        unanchored: [],
        skippedFiles: [],
        coverage: makeCoverage('FULL'),
        model: 'm',
      },
      { headSha: 'abcdef123', model: 'm', durationMs: 1000, maxAnnotations: 200 }
    );

    const expectedPosted = Math.min(count, 200);
    assert.equal(out.annotations.length, expectedPosted);
    assert.equal(out.notAnnotated, Math.max(0, count - 200));
    const batches = batchAnnotations(out.annotations);
    for (const batch of batches) {
      assert.ok(batch.length >= 1 && batch.length <= 50);
    }
    assert.equal(batches.reduce((acc, b) => acc + b.length, 0), expectedPosted);
    assert.ok(out.summary.length <= MAX_CHECK_SUMMARY_LENGTH);
    assert.ok(out.text.length <= MAX_CHECK_TEXT_LENGTH);
    assert.ok(out.summary.includes(`posted_annotations=${expectedPosted}`));
  }

  assert.equal(buildSupersededCheckOutput({ oldSha: '1111111', newerSha: '2222222' }).conclusion, 'cancelled');
  assert.equal(buildInterruptedCheckOutput('SIGTERM').conclusion, 'failure');
  assert.equal(buildSkippedBusyCheckOutput().conclusion, 'failure');

  // Partial publishing fails closed regardless of whether critical or non-critical findings exist
  const criticalResult: ReviewResult = {
    status: 'success',
    headSha: 'abcdef123',
    findings: [makeFinding({ severity: 'critical' })],
    unanchored: [],
    skippedFiles: [],
    coverage: makeCoverage('FULL'),
    model: 'm',
  };
  const criticalCtx = {
    headSha: 'abcdef123',
    model: 'm',
    durationMs: 1000,
    partialPublishing: { posted: 0, total: 1, reason: 'Batch API timeout' },
  };
  const partialCritical = buildPartialPublishingCheckOutput(
    buildCheckOutput(criticalResult, criticalCtx),
    criticalResult,
    criticalCtx
  );
  assert.equal(partialCritical.conclusion, 'failure');

  const nonCriticalResult: ReviewResult = { ...criticalResult, findings: [makeFinding({ severity: 'high' })] };
  const partialNonCritical = buildPartialPublishingCheckOutput(
    buildCheckOutput(nonCriticalResult, criticalCtx),
    nonCriticalResult,
    criticalCtx
  );
  assert.equal(partialNonCritical.conclusion, 'failure');
});
