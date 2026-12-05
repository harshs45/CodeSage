import path from 'node:path';
import { ReviewCoverage, ReviewFile, SkippedFile } from '../types';
import {
  parseAndAnnotatePatch,
  ParsedHunk,
  splitHunksIntoChunks,
  truncateAnnotatedHunksToLimit,
} from './diffParser';

const BINARY_EXTENSIONS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.tiff', '.tif',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.woff', '.woff2', '.ttf', '.eot', '.otf',
  '.mp3', '.mp4', '.mov', '.avi', '.mkv', '.wav', '.flac',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.class', '.jar', '.war',
  '.pyc', '.pyo', '.o', '.a', '.lib', '.wasm', '.sqlite', '.db',
]);

const LOCKFILE_NAMES = new Set<string>([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'npm-shrinkwrap.json',
  'cargo.lock',
  'poetry.lock',
  'gemfile.lock',
  'composer.lock',
  'pipfile.lock',
  'go.sum',
  'podfile.lock',
  'flake.lock',
  'uv.lock',
]);

const VENDOR_OR_BUILD_SEGMENTS = new Set<string>([
  'node_modules',
  'vendor',
  'vendors',
  'third_party',
  'third-party',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '__pycache__',
  'target',
  'pods',
]);

const DOC_EXTENSIONS = new Set<string>(['.md', '.mdx', '.txt', '.rst', '.adoc']);
const CONFIG_INFRA_EXTENSIONS = new Set<string>([
  '.sql', '.yml', '.yaml', '.toml', '.ini', '.conf', '.json', '.tf', '.hcl', '.prisma',
]);

export interface PreparedReviewFile {
  filename: string;
  status: string;
  tier: 1 | 2 | 3 | 4;
  annotatedPatch: string;
  addedLines: Set<number>;
  truncated: boolean;
  chunkIndex?: number;
  totalChunks?: number;
}

export interface PreparedReviewInput {
  includedFiles: PreparedReviewFile[];
  skippedFiles: SkippedFile[];
  coverage: ReviewCoverage;
  totalChars: number;
}

export interface FileSelectionLimits {
  maxFiles: number;
  maxCharsPerPatch: number;
  maxTotalChars: number;
  hitFileListingCap?: boolean;
}

export function classifyPolicyExclusion(file: ReviewFile): string | null {
  const normalized = file.filename.replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);
  const segments = lower.split('/');

  if (file.status === 'removed') {
    return 'removed file (no new-side lines)';
  }

  if (LOCKFILE_NAMES.has(base)) {
    return 'lockfile';
  }

  if (BINARY_EXTENSIONS.has(ext)) {
    return 'binary file';
  }

  if (
    base.endsWith('.min.js') ||
    base.endsWith('.min.css') ||
    base.endsWith('.min.mjs') ||
    base.endsWith('.min.cjs') ||
    base.endsWith('.map')
  ) {
    return 'minified or sourcemap file';
  }

  if (segments.some((seg) => VENDOR_OR_BUILD_SEGMENTS.has(seg))) {
    return 'vendored or bundled asset';
  }

  if (
    /\.generated\./i.test(base) ||
    /\.gen\./i.test(base) ||
    base.endsWith('_pb2.py') ||
    base.endsWith('.pb.go') ||
    base.endsWith('.pb.ts')
  ) {
    return 'generated code';
  }

  if (file.status === 'renamed' && (!file.patch || file.patch.trim().length === 0)) {
    return 'renamed file without patch';
  }

  if (!file.patch || file.patch.trim().length === 0) {
    return 'patch unavailable';
  }

  return null;
}

/**
 * Tier 1: application source code
 * Tier 2: config / infrastructure / SQL / migrations
 * Tier 3: tests
 * Tier 4: docs
 */
export function getFileTier(filename: string): 1 | 2 | 3 | 4 {
  const lower = filename.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);
  const segments = lower.split('/');

  // Tier 3: Tests
  if (
    segments.some((s) => s === 'test' || s === 'tests' || s === '__tests__' || s === 'spec' || s === 'e2e') ||
    /\.(test|spec)\.[^.]+$/.test(base) ||
    /_test\.[^.]+$/.test(base) ||
    base.startsWith('test_')
  ) {
    return 3;
  }

  // Tier 4: Docs
  if (
    DOC_EXTENSIONS.has(ext) ||
    segments.includes('docs') ||
    base === 'license' ||
    base.startsWith('readme') ||
    base.startsWith('changelog')
  ) {
    return 4;
  }

  // Tier 2: Config / Infra / SQL / Migrations
  if (
    CONFIG_INFRA_EXTENSIONS.has(ext) ||
    segments.some((s) => s === 'migrations' || s === 'migration' || s === '.github' || s === 'terraform' || s === 'k8s' || s === 'helm') ||
    base === 'dockerfile' ||
    base.startsWith('dockerfile.') ||
    base.startsWith('docker-compose') ||
    base === 'makefile' ||
    base.startsWith('.env')
  ) {
    return 2;
  }

  // Tier 1: Application source code
  return 1;
}

interface CandidateFile {
  file: ReviewFile;
  tier: 1 | 2 | 3 | 4;
  hunks: ParsedHunk[];
  fullAnnotatedLength: number;
}

export function prepareFilesForReview(
  files: ReviewFile[],
  limits: FileSelectionLimits
): PreparedReviewInput {
  const skippedFiles: SkippedFile[] = [];
  const candidates: CandidateFile[] = [];

  let filesExcludedByPolicy = 0;
  let unparseableFiles = 0;

  for (const file of files) {
    const policyReason = classifyPolicyExclusion(file);
    if (policyReason !== null) {
      filesExcludedByPolicy++;
      skippedFiles.push({
        filename: file.filename,
        stage: 'policy',
        reason: policyReason,
      });
      continue;
    }

    const parsed = parseAndAnnotatePatch(file.patch ?? '');
    if (!parsed.ok) {
      unparseableFiles++;
      skippedFiles.push({
        filename: file.filename,
        stage: 'unparseable',
        reason: parsed.reason,
      });
      continue;
    }

    candidates.push({
      file,
      tier: getFileTier(file.filename),
      hunks: parsed.hunks,
      fullAnnotatedLength: parsed.annotatedPatch.length,
    });
  }

  // Deterministic ordering: tier ascending, then filename lexicographically.
  candidates.sort((a, b) => {
    if (a.tier !== b.tier) {
      return a.tier - b.tier;
    }
    return a.file.filename.localeCompare(b.file.filename, 'en');
  });

  const includedFiles: PreparedReviewFile[] = [];
  let totalChars = 0;
  let filesSkippedByLimits = 0;
  let filesTruncated = 0;

  for (const candidate of candidates) {
    if (includedFiles.length >= limits.maxFiles) {
      filesSkippedByLimits++;
      skippedFiles.push({
        filename: candidate.file.filename,
        stage: 'limit',
        reason: `exceeded max files per review (${limits.maxFiles})`,
      });
      continue;
    }

    const remainingTotal = limits.maxTotalChars - totalChars;
    if (remainingTotal <= 0) {
      filesSkippedByLimits++;
      skippedFiles.push({
        filename: candidate.file.filename,
        stage: 'limit',
        reason: `exceeded max total characters per request (${limits.maxTotalChars})`,
      });
      continue;
    }

    const effectiveMax = Math.min(limits.maxCharsPerPatch, remainingTotal);
    const truncResult = truncateAnnotatedHunksToLimit(candidate.hunks, effectiveMax);

    if (truncResult === null) {
      filesSkippedByLimits++;
      const reason =
        candidate.fullAnnotatedLength > limits.maxCharsPerPatch
          ? `first hunk exceeds max chars per patch (${limits.maxCharsPerPatch})`
          : `exceeded max total characters per request (${limits.maxTotalChars})`;
      skippedFiles.push({
        filename: candidate.file.filename,
        stage: 'limit',
        reason,
      });
      continue;
    }

    if (truncResult.truncated) {
      filesTruncated++;
      skippedFiles.push({
        filename: candidate.file.filename,
        stage: 'limit',
        reason: 'truncated at hunk boundary due to patch/total size limit',
      });
    }

    totalChars += truncResult.annotatedPatch.length;
    includedFiles.push({
      filename: candidate.file.filename,
      status: candidate.file.status,
      tier: candidate.tier,
      annotatedPatch: truncResult.annotatedPatch,
      addedLines: truncResult.includedAddedLines,
      truncated: truncResult.truncated,
    });
  }

  const hitFileListingCap = Boolean(limits.hitFileListingCap);
  const reasons: string[] = [];
  if (hitFileListingCap) {
    reasons.push('GitHub changed-files listing reached the 3,000-file cap');
  }
  if (filesSkippedByLimits > 0) {
    reasons.push(`${filesSkippedByLimits} reviewable file(s) skipped due to input limits`);
  }
  if (filesTruncated > 0) {
    reasons.push(`${filesTruncated} patch(es) truncated at hunk boundary`);
  }
  if (unparseableFiles > 0) {
    reasons.push(`${unparseableFiles} file(s) had unparseable patches`);
  }

  const isPartial =
    hitFileListingCap ||
    filesSkippedByLimits > 0 ||
    filesTruncated > 0 ||
    unparseableFiles > 0;

  return {
    includedFiles,
    skippedFiles,
    totalChars,
    coverage: {
      status: isPartial ? 'PARTIAL' : 'FULL',
      filesReceived: files.length,
      filesReviewed: includedFiles.length,
      filesExcludedByPolicy,
      filesSkippedByLimits,
      filesTruncated,
      unparseableFiles,
      hitFileListingCap,
      reasons,
    },
  };
}

export interface BatchPlanLimits {
  maxFilesPerReview: number;
  maxCharsPerChunk: number;
  maxUserPromptCharsPerRequest: number;
  maxFilesPerRequest: number;
  maxRequestsPerReview: number;
  hitFileListingCap?: boolean;
}

export interface PlannedReviewBatch {
  files: PreparedReviewFile[];
  estimatedPromptChars: number;
}

export interface PlannedReviewBatches {
  batches: PlannedReviewBatch[];
  skippedFiles: SkippedFile[];
  coverage: ReviewCoverage;
}

const FILE_WRAPPER_OVERHEAD_CHARS = 160;
const PROMPT_PREAMBLE_CHARS = 80;

export function estimateFileBlockChars(file: PreparedReviewFile): number {
  return Math.min(300, file.filename.length) * 2 + FILE_WRAPPER_OVERHEAD_CHARS + file.annotatedPatch.length;
}

/**
 * Splits eligible PR diffs into sequential request batches within per-request prompt and file caps,
 * splitting oversized files across hunk/line boundaries instead of silently skipping them.
 */
export function planReviewBatches(
  files: ReviewFile[],
  limits: BatchPlanLimits
): PlannedReviewBatches {
  const skippedFiles: SkippedFile[] = [];
  const candidates: CandidateFile[] = [];

  let filesExcludedByPolicy = 0;
  let unparseableFiles = 0;

  for (const file of files) {
    const policyReason = classifyPolicyExclusion(file);
    if (policyReason !== null) {
      filesExcludedByPolicy++;
      skippedFiles.push({
        filename: file.filename,
        stage: 'policy',
        reason: policyReason,
      });
      continue;
    }

    const parsed = parseAndAnnotatePatch(file.patch ?? '');
    if (!parsed.ok) {
      unparseableFiles++;
      skippedFiles.push({
        filename: file.filename,
        stage: 'unparseable',
        reason: parsed.reason,
      });
      continue;
    }

    candidates.push({
      file,
      tier: getFileTier(file.filename),
      hunks: parsed.hunks,
      fullAnnotatedLength: parsed.annotatedPatch.length,
    });
  }

  candidates.sort((a, b) => {
    if (a.tier !== b.tier) {
      return a.tier - b.tier;
    }
    return a.file.filename.localeCompare(b.file.filename, 'en');
  });

  const maxFiles = Math.max(0, limits.maxFilesPerReview);
  const eligibleCandidates = candidates.slice(0, maxFiles);
  const overFileLimit = candidates.slice(maxFiles);

  let filesSkippedByLimits = 0;
  for (const dropped of overFileLimit) {
    filesSkippedByLimits++;
    skippedFiles.push({
      filename: dropped.file.filename,
      stage: 'limit',
      reason: `exceeded max files per review (${limits.maxFilesPerReview})`,
    });
  }

  const safePromptBudget = Math.max(800, limits.maxUserPromptCharsPerRequest);
  const maxChunkPatchBudget = Math.max(
    500,
    Math.min(limits.maxCharsPerChunk, safePromptBudget - FILE_WRAPPER_OVERHEAD_CHARS - 200)
  );

  const allChunks: PreparedReviewFile[] = [];
  const truncatedLineFiles = new Set<string>();

  for (const candidate of eligibleCandidates) {
    const chunks = splitHunksIntoChunks(candidate.hunks, maxChunkPatchBudget);
    const hasLineTruncation = chunks.some((c) => Boolean(c.hasTruncatedLine));
    if (hasLineTruncation) {
      truncatedLineFiles.add(candidate.file.filename);
    }

    chunks.forEach((chunk, idx) => {
      allChunks.push({
        filename: candidate.file.filename,
        status: candidate.file.status,
        tier: candidate.tier,
        annotatedPatch: chunk.annotatedPatch,
        addedLines: chunk.addedLines,
        truncated: Boolean(chunk.hasTruncatedLine),
        chunkIndex: idx + 1,
        totalChunks: chunks.length,
      });
    });
  }

  const maxFilesPerReq = Math.max(1, limits.maxFilesPerRequest);
  const allBatches: PlannedReviewBatch[] = [];
  let currentFiles: PreparedReviewFile[] = [];
  let currentChars = PROMPT_PREAMBLE_CHARS;

  for (const chunk of allChunks) {
    const chunkCost = estimateFileBlockChars(chunk);
    const exceedsChars =
      currentFiles.length > 0 && currentChars + 2 + chunkCost > safePromptBudget;
    const exceedsFiles = currentFiles.length >= maxFilesPerReq;

    if (exceedsChars || exceedsFiles) {
      allBatches.push({
        files: currentFiles,
        estimatedPromptChars: currentChars,
      });
      currentFiles = [];
      currentChars = PROMPT_PREAMBLE_CHARS;
    }

    currentFiles.push(chunk);
    currentChars += (currentFiles.length > 1 ? 2 : 0) + chunkCost;
  }

  if (currentFiles.length > 0) {
    allBatches.push({
      files: currentFiles,
      estimatedPromptChars: currentChars,
    });
  }

  const maxBatches = Math.max(1, limits.maxRequestsPerReview);
  const includedBatches = allBatches.slice(0, maxBatches);
  const overflowBatches = allBatches.slice(maxBatches);

  const includedChunkCounts = new Map<string, number>();
  for (const batch of includedBatches) {
    for (const f of batch.files) {
      includedChunkCounts.set(f.filename, (includedChunkCounts.get(f.filename) ?? 0) + 1);
    }
  }

  const droppedChunkFiles = new Set<string>();
  for (const batch of overflowBatches) {
    for (const f of batch.files) {
      droppedChunkFiles.add(f.filename);
    }
  }

  const truncatedFilesSet = new Set<string>(truncatedLineFiles);
  for (const fname of truncatedLineFiles) {
    skippedFiles.push({
      filename: fname,
      stage: 'limit',
      reason: 'oversized single diff line was truncated to fit batch request limit',
    });
  }

  for (const fname of droppedChunkFiles) {
    const includedCount = includedChunkCounts.get(fname) ?? 0;
    if (includedCount > 0) {
      truncatedFilesSet.add(fname);
      skippedFiles.push({
        filename: fname,
        stage: 'limit',
        reason: `remaining chunks skipped after max requests per review (${maxBatches})`,
      });
      for (const batch of includedBatches) {
        for (const f of batch.files) {
          if (f.filename === fname) {
            f.truncated = true;
          }
        }
      }
    } else {
      truncatedFilesSet.delete(fname);
      filesSkippedByLimits++;
      skippedFiles.push({
        filename: fname,
        stage: 'limit',
        reason: `exceeded max requests per review (${maxBatches})`,
      });
    }
  }

  const filesTruncated = truncatedFilesSet.size;
  const hitFileListingCap = Boolean(limits.hitFileListingCap);
  const reasons: string[] = [];
  if (hitFileListingCap) {
    reasons.push('GitHub changed-files listing reached the 3,000-file cap');
  }
  if (filesSkippedByLimits > 0) {
    reasons.push(`${filesSkippedByLimits} reviewable file(s) skipped due to input limits`);
  }
  if (filesTruncated > 0) {
    reasons.push(`${filesTruncated} file(s) partially reviewed due to request budget or line cap`);
  }
  if (unparseableFiles > 0) {
    reasons.push(`${unparseableFiles} file(s) had unparseable patches`);
  }

  const isPartial =
    hitFileListingCap ||
    filesSkippedByLimits > 0 ||
    filesTruncated > 0 ||
    unparseableFiles > 0;

  return {
    batches: includedBatches,
    skippedFiles,
    coverage: {
      status: isPartial ? 'PARTIAL' : 'FULL',
      filesReceived: files.length,
      filesReviewed: includedChunkFilesCount(includedChunkCounts),
      filesExcludedByPolicy,
      filesSkippedByLimits,
      filesTruncated,
      unparseableFiles,
      hitFileListingCap,
      batchesPlanned: allBatches.length,
      batchesExecuted: includedBatches.length,
      reasons,
    },
  };
}

function includedChunkFilesCount(map: Map<string, number>): number {
  let count = 0;
  for (const n of map.values()) {
    if (n > 0) count++;
  }
  return count;
}
