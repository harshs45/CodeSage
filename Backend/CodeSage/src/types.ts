export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type FindingCategory = 'security' | 'bug' | 'logic' | 'performance' | 'maintainability';
export type Confidence = 'low' | 'medium' | 'high';

export interface ReviewFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
  previous_filename?: string;
}

export interface ReviewInput {
  owner: string;
  repo: string;
  pull_number: number;
  title: string;
  headSha?: string;
  files: ReviewFile[];
}

export interface ReviewFinding {
  severity: Severity;
  category: FindingCategory;
  message: string;
  filename: string;
  line: number | null;
  suggestion: string;
  confidence: Confidence;
}

export interface SkippedFile {
  filename: string;
  stage: 'policy' | 'limit' | 'unparseable';
  reason: string;
}

export interface ReviewCoverage {
  status: 'FULL' | 'PARTIAL';
  filesReceived: number;
  filesReviewed: number;
  filesExcludedByPolicy: number;
  filesSkippedByLimits: number;
  filesTruncated: number;
  unparseableFiles: number;
  hitFileListingCap: boolean;
  reasons: string[];
}

export interface ReviewUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type ReviewErrorCode =
  | 'CONFIG_ERROR'
  | 'UNAUTHORIZED'
  | 'MODEL_NOT_FOUND'
  | 'RATE_LIMITED'
  | 'PROVIDER_ERROR'
  | 'NETWORK_ERROR'
  | 'TIMEOUT'
  | 'CONTEXT_LENGTH_EXCEEDED'
  | 'RESPONSE_TRUNCATED'
  | 'INVALID_MODEL_OUTPUT'
  | 'GITHUB_UNAUTHORIZED'
  | 'GITHUB_FORBIDDEN'
  | 'GITHUB_NOT_FOUND'
  | 'GITHUB_RATE_LIMIT'
  | 'GITHUB_API_ERROR'
  | 'UNEXPECTED_ERROR';

export type ReviewResult =
  | {
      status: 'success';
      headSha: string;
      findings: ReviewFinding[];
      unanchored: ReviewFinding[];
      skippedFiles: SkippedFile[];
      coverage: ReviewCoverage;
      model: string;
      usage?: ReviewUsage;
    }
  | {
      status: 'failed';
      errorCode: ReviewErrorCode;
      safeMessage: string;
    };
