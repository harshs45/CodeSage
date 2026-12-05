import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAndAnnotatePatch,
  splitAnnotatedPatchInHalf,
  splitHunksIntoChunks,
  truncateAnnotatedHunksToLimit,
} from '../src/diff/diffParser';
import { planReviewBatches, prepareFilesForReview } from '../src/diff/fileFilter';
import { sanitizeMultiLine, sanitizeSingleLine } from '../src/sanitizer';
import { formatResultStateLine, formatReviewLogBlock } from '../src/logging/reviewLogger';
import { ReviewFile } from '../src/types';

test('parseAndAnnotatePatch handles multiple hunks, optional counts, CRLF, and no-newline marker', () => {
  const patch = [
    '@@ -1 +1,2 @@',
    ' line1',
    '+addedAt2',
    '@@ -10,3 +11,3 @@ function demo() {',
    ' ctx11',
    '-removedOld11',
    '+addedNew12',
    ' ctx13',
    '\\ No newline at end of file',
  ].join('\r\n');

  const parsed = parseAndAnnotatePatch(patch);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  assert.equal(parsed.hunks.length, 2);
  assert.deepEqual(Array.from(parsed.addedLines), [2, 12]);
  assert.match(parsed.annotatedPatch, /^@@ -1 \+1,2 @@/m);
  assert.match(parsed.annotatedPatch, /^L1   line1$/m);
  assert.match(parsed.annotatedPatch, /^L2 \+ addedAt2$/m);
  assert.match(parsed.annotatedPatch, /^ {5}- removedOld11$/m);
  assert.match(parsed.annotatedPatch, /^L12 \+ addedNew12$/m);
  assert.match(parsed.annotatedPatch, /^\\ No newline at end of file$/m);
});

test('parseAndAnnotatePatch handles additions-only, deletions-only, and empty patch', () => {
  const additionsOnly = ['@@ -0,0 +1,2 @@', '+const a = 1;', '+const b = 2;'].join('\n');
  const addRes = parseAndAnnotatePatch(additionsOnly);
  assert.equal(addRes.ok, true);
  if (addRes.ok) {
    assert.deepEqual(Array.from(addRes.addedLines), [1, 2]);
  }

  const deletionsOnly = ['@@ -5,2 +4,0 @@', '-old1', '-old2'].join('\n');
  const delRes = parseAndAnnotatePatch(deletionsOnly);
  assert.equal(delRes.ok, true);
  if (delRes.ok) {
    assert.deepEqual(Array.from(delRes.addedLines), []);
    assert.ok(!delRes.annotatedPatch.includes('L4'));
  }

  const emptyRes = parseAndAnnotatePatch('   \n');
  assert.equal(emptyRes.ok, false);
});

test('prepareFilesForReview excludes policy files while keeping FULL coverage when all reviewable files fit', () => {
  const files: ReviewFile[] = [
    { filename: 'package-lock.json', status: 'modified', additions: 100, deletions: 50, changes: 150, patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'logo.png', status: 'added', additions: 0, deletions: 0, changes: 0 },
    { filename: 'dist/bundle.js', status: 'modified', additions: 10, deletions: 0, changes: 10, patch: '@@ -0,0 +1 @@\n+x' },
    { filename: 'src/old.ts', status: 'removed', additions: 0, deletions: 5, changes: 5, patch: '@@ -1 +0,0 @@\n-x' },
    { filename: 'src/renamed.ts', status: 'renamed', previous_filename: 'src/was.ts', additions: 0, deletions: 0, changes: 0 },
    { filename: 'src/renamedWithPatch.ts', status: 'renamed', previous_filename: 'src/was2.ts', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n export const a = 1;\n+export const b = 2;' },
    { filename: 'src/api.generated.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -0,0 +1 @@\n+x' },
    { filename: 'src/index.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: '@@ -1 +1,2 @@\n const x = 1;\n+const y = 2;' },
  ];

  const prepared = prepareFilesForReview(files, {
    maxFiles: 30,
    maxCharsPerPatch: 12000,
    maxTotalChars: 60000,
  });

  assert.equal(prepared.coverage.status, 'FULL');
  assert.equal(prepared.coverage.filesReceived, 8);
  assert.equal(prepared.coverage.filesReviewed, 2);
  assert.equal(prepared.coverage.filesExcludedByPolicy, 6);
  assert.deepEqual(
    prepared.includedFiles.map((f) => f.filename),
    ['src/index.ts', 'src/renamedWithPatch.ts']
  );
});

test('prepareFilesForReview orders by tier/filename, enforces caps, truncates at hunk boundary, and marks PARTIAL', () => {
  const makePatch = (line: string) => `@@ -1 +1,2 @@\n a\n+${line}`;
  const files: ReviewFile[] = [
    { filename: 'README.md', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: makePatch('doc') },
    { filename: 'test/app.test.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: makePatch('test') },
    { filename: 'migrations/001.sql', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: makePatch('sql') },
    { filename: 'src/z.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: makePatch('z') },
    { filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, changes: 1, patch: makePatch('a') },
  ];

  const prepared = prepareFilesForReview(files, {
    maxFiles: 3,
    maxCharsPerPatch: 12000,
    maxTotalChars: 60000,
  });

  assert.equal(prepared.coverage.status, 'PARTIAL');
  assert.deepEqual(
    prepared.includedFiles.map((f) => f.filename),
    ['src/a.ts', 'src/z.ts', 'migrations/001.sql']
  );
  assert.equal(prepared.coverage.filesSkippedByLimits, 2);

  // Hunk boundary truncation test
  const twoHunks = [
    '@@ -1 +1,2 @@',
    ' a',
    '+b',
    '@@ -20 +21,2 @@',
    ' c',
    '+d',
  ].join('\n');
  const parsed = parseAndAnnotatePatch(twoHunks);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const truncated = truncateAnnotatedHunksToLimit(parsed.hunks, parsed.hunks[0].annotatedText.length + 5);
    assert.ok(truncated !== null);
    assert.equal(truncated.truncated, true);
    assert.deepEqual(Array.from(truncated.includedAddedLines), [2]);
    assert.ok(!truncated.annotatedPatch.includes('@@ -20'));
  }

  // 3,000-file cap forces PARTIAL coverage
  const capPrepared = prepareFilesForReview([files[4]], {
    maxFiles: 30,
    maxCharsPerPatch: 12000,
    maxTotalChars: 60000,
    hitFileListingCap: true,
  });
  assert.equal(capPrepared.coverage.status, 'PARTIAL');
  assert.equal(capPrepared.coverage.hitFileListingCap, true);
});

test('sanitizer neutralizes ANSI codes, control chars, forged banners, and masks secrets', () => {
  const dirtySingle = 'src/\x1b[31mevil.ts\x1b[0m\nStatus: SUCCESS\x07';
  const cleanSingle = sanitizeSingleLine(dirtySingle);
  assert.ok(!cleanSingle.includes('\x1b'));
  assert.ok(!cleanSingle.includes('\n'));
  assert.ok(!cleanSingle.includes('\x07'));

  const dirtyMulti = [
    'Found issue with key gsk_1234567890abcdef and Bearer secret_token_123456',
    'JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123',
    '================ CODE SAGE REVIEW ================',
    'Status: SUCCESS',
    'REVIEW COMPLETE: 0 findings',
  ].join('\n');
  const cleanMulti = sanitizeMultiLine(dirtyMulti);
  assert.ok(cleanMulti.includes('gsk_****'));
  assert.ok(!cleanMulti.includes('gsk_1234567890abcdef'));
  assert.ok(cleanMulti.includes('Bearer secr****'));
  assert.ok(!cleanMulti.includes('secret_token_123456'));
  assert.ok(cleanMulti.includes('eyJh****'));
  assert.ok(!cleanMulti.includes('signature123'));
  assert.ok(cleanMulti.includes('[sanitized] Status: SUCCESS'));
  assert.ok(cleanMulti.includes('[sanitized] REVIEW COMPLETE: 0 findings'));
});

test('reviewLogger uses exact shared result states for FULL zero, PARTIAL zero, and FAILED', () => {
  const baseCoverage = {
    filesReceived: 1,
    filesReviewed: 1,
    filesExcludedByPolicy: 0,
    filesSkippedByLimits: 0,
    filesTruncated: 0,
    unparseableFiles: 0,
    hitFileListingCap: false,
    reasons: [],
  };

  assert.equal(
    formatResultStateLine({
      status: 'success',
      headSha: 'abc',
      findings: [],
      unanchored: [],
      skippedFiles: [],
      coverage: { ...baseCoverage, status: 'FULL' },
      model: 'm',
    }),
    'REVIEW COMPLETE: 0 findings'
  );

  assert.equal(
    formatResultStateLine({
      status: 'success',
      headSha: 'abc',
      findings: [],
      unanchored: [],
      skippedFiles: [],
      coverage: { ...baseCoverage, status: 'PARTIAL', filesSkippedByLimits: 1 },
      model: 'm',
    }),
    'REVIEW COMPLETE: 0 findings (PARTIAL COVERAGE)'
  );

  const failBlock = formatReviewLogBlock(
    {
      status: 'failed',
      errorCode: 'MODEL_NOT_FOUND',
      safeMessage: 'Configured Groq model is unavailable.',
    },
    {
      owner: 'harshs45',
      repo: 'CodeSage-Test',
      pullNumber: 1,
      headSha: 'abc',
      deliveryId: 'del-1',
      durationMs: 1200,
    }
  );
  assert.ok(failBlock.includes('Status: FAILED'));
  assert.ok(failBlock.includes('REVIEW FAILED: Configured Groq model is unavailable.'));
  assert.ok(!failBlock.includes('Status: SUCCESS'));
});

test('splitHunksIntoChunks and planReviewBatches split oversized patches cleanly and maintain FULL coverage', () => {
  const manyLines = Array.from({ length: 40 }, (_, i) => `+const v${i} = "${'a'.repeat(40)}";`);
  const patch = ['@@ -0,0 +1,40 @@', ...manyLines].join('\n');
  const parsed = parseAndAnnotatePatch(patch);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const chunks = splitHunksIntoChunks(parsed.hunks, 600);
  assert.ok(chunks.length >= 3);
  const unionLines = new Set<number>();
  for (const chunk of chunks) {
    assert.ok(chunk.annotatedPatch.startsWith('@@ -0,0 +1,40 @@'));
    for (const line of chunk.addedLines) {
      assert.equal(unionLines.has(line), false);
      unionLines.add(line);
    }
  }
  assert.equal(unionLines.size, 40);

  const halfSplit = splitAnnotatedPatchInHalf(parsed.annotatedPatch, parsed.addedLines);
  assert.ok(halfSplit !== null);
  assert.ok(halfSplit[0].annotatedPatch.length < parsed.annotatedPatch.length);
  assert.ok(halfSplit[1].annotatedPatch.length < parsed.annotatedPatch.length);
  assert.ok(halfSplit[1].annotatedPatch.startsWith('@@ -0,0 +1,40 @@'));
  assert.equal(halfSplit[0].addedLines.size + halfSplit[1].addedLines.size, 40);

  const reviewFiles: ReviewFile[] = Array.from({ length: 8 }, (_, idx) => ({
    filename: `src/mod${idx}.ts`,
    status: 'modified',
    additions: 10,
    deletions: 0,
    changes: 10,
    patch: ['@@ -0,0 +1,10 @@', ...Array.from({ length: 10 }, (__, l) => `+const x${l} = "${'b'.repeat(80)}";`)].join('\n'),
  }));

  const fullPlan = planReviewBatches(reviewFiles, {
    maxFilesPerReview: 30,
    maxCharsPerChunk: 3000,
    maxUserPromptCharsPerRequest: 3500,
    maxFilesPerRequest: 3,
    maxRequestsPerReview: 10,
  });
  assert.equal(fullPlan.coverage.status, 'FULL');
  assert.equal(fullPlan.coverage.filesReviewed, 8);
  assert.ok(fullPlan.batches.length >= 3);
  for (const batch of fullPlan.batches) {
    assert.ok(batch.files.length <= 3);
    assert.ok(batch.estimatedPromptChars <= 3500);
  }

  const cappedPlan = planReviewBatches(reviewFiles, {
    maxFilesPerReview: 30,
    maxCharsPerChunk: 3000,
    maxUserPromptCharsPerRequest: 3500,
    maxFilesPerRequest: 2,
    maxRequestsPerReview: 2,
  });
  assert.equal(cappedPlan.coverage.status, 'PARTIAL');
  assert.equal(cappedPlan.batches.length, 2);
  assert.equal(cappedPlan.coverage.filesReviewed + cappedPlan.coverage.filesSkippedByLimits, 8);
});
