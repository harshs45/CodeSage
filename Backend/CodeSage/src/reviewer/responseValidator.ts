import {
  AgentId,
  Confidence,
  FindingCategory,
  ReviewErrorCode,
  ReviewFinding,
  Severity,
} from '../types';
import { PreparedReviewFile } from '../diff/fileFilter';
import { sanitizeMultiLine, sanitizeSingleLine } from '../sanitizer';

const ALLOWED_SEVERITIES = new Set<Severity>(['critical', 'high', 'medium', 'low', 'info']);
const ALLOWED_CATEGORIES = new Set<FindingCategory>([
  'security',
  'bug',
  'logic',
  'performance',
  'maintainability',
  'database',
  'accessibility',
]);
const ALLOWED_CONFIDENCE = new Set<Confidence>(['low', 'medium', 'high']);
const ALLOWED_FINDING_KEYS = new Set<string>([
  'severity',
  'category',
  'filename',
  'line',
  'message',
  'suggestion',
  'confidence',
]);

export const MAX_UNANCHORED_FINDINGS = 20;
export const MAX_FINDING_TEXT_LENGTH = 2000;

export type ValidationResult =
  | {
      ok: true;
      anchored: ReviewFinding[];
      unanchored: ReviewFinding[];
    }
  | {
      ok: false;
      errorCode: ReviewErrorCode;
      safeMessage: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function stripJsonCodeFences(raw: string): string {
  let trimmed = raw.trim();
  // Some reasoning models prepend a <think>...</think> block before JSON output.
  trimmed = trimmed.replace(/^<think>[\s\S]*?<\/think>\s*/i, '').trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

export function validateModelResponse(params: {
  rawContent: string | null | undefined;
  finishReason: string | undefined;
  includedFiles: PreparedReviewFile[];
  agentId?: AgentId;
  promptVersion?: string;
}): ValidationResult {
  if (params.finishReason === 'length') {
    return {
      ok: false,
      errorCode: 'RESPONSE_TRUNCATED',
      safeMessage: 'Model output was truncated (finish_reason=length) before completion.',
    };
  }

  if (params.finishReason && params.finishReason !== 'stop') {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_OUTPUT',
      safeMessage: `Model completion did not finish normally (finish_reason=${sanitizeSingleLine(params.finishReason, 40)}).`,
    };
  }

  if (typeof params.rawContent !== 'string' || params.rawContent.trim().length === 0) {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_OUTPUT',
      safeMessage: 'Model returned an empty response.',
    };
  }

  const cleaned = stripJsonCodeFences(params.rawContent);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned) as unknown;
  } catch {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_OUTPUT',
      safeMessage: 'Model output is not valid JSON.',
    };
  }

  if (!isRecord(parsed)) {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_OUTPUT',
      safeMessage: 'Model JSON root must be an object.',
    };
  }

  const rootKeys = Object.keys(parsed);
  if (rootKeys.length !== 1 || rootKeys[0] !== 'findings' || !Array.isArray(parsed.findings)) {
    return {
      ok: false,
      errorCode: 'INVALID_MODEL_OUTPUT',
      safeMessage: 'Model JSON must contain only a "findings" array.',
    };
  }

  const filesByName = new Map<string, PreparedReviewFile>();
  for (const file of params.includedFiles) {
    const existing = filesByName.get(file.filename);
    if (!existing) {
      filesByName.set(file.filename, file);
    } else {
      const mergedAdded = new Set<number>(existing.addedLines);
      for (const line of file.addedLines) {
        mergedAdded.add(line);
      }
      filesByName.set(file.filename, {
        ...existing,
        addedLines: mergedAdded,
      });
    }
  }

  const anchored: ReviewFinding[] = [];
  const unanchored: ReviewFinding[] = [];

  for (let i = 0; i < parsed.findings.length; i++) {
    const item = parsed.findings[i];
    if (!isRecord(item)) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} must be an object.`,
      };
    }

    for (const key of Object.keys(item)) {
      if (!ALLOWED_FINDING_KEYS.has(key)) {
        return {
          ok: false,
          errorCode: 'INVALID_MODEL_OUTPUT',
          safeMessage: `Finding at index ${i} contains unexpected field "${sanitizeSingleLine(key, 50)}".`,
        };
      }
    }

    if (typeof item.severity !== 'string' || !ALLOWED_SEVERITIES.has(item.severity as Severity)) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has invalid severity.`,
      };
    }

    if (
      typeof item.category !== 'string' ||
      !ALLOWED_CATEGORIES.has(item.category as FindingCategory)
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has invalid category.`,
      };
    }

    if (
      typeof item.confidence !== 'string' ||
      !ALLOWED_CONFIDENCE.has(item.confidence as Confidence)
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has invalid confidence.`,
      };
    }

    if (typeof item.filename !== 'string' || item.filename.trim().length === 0) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} is missing a valid filename.`,
      };
    }

    const matchedFile = filesByName.get(item.filename);
    if (!matchedFile) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} references filename not in request.`,
      };
    }

    if (
      item.line !== null &&
      (typeof item.line !== 'number' || !Number.isInteger(item.line) || item.line < 1)
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has an invalid line number.`,
      };
    }

    if (
      typeof item.message !== 'string' ||
      item.message.trim().length === 0 ||
      item.message.length > MAX_FINDING_TEXT_LENGTH
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has an invalid or empty message.`,
      };
    }

    if (
      typeof item.suggestion !== 'string' ||
      item.suggestion.trim().length === 0 ||
      item.suggestion.length > MAX_FINDING_TEXT_LENGTH
    ) {
      return {
        ok: false,
        errorCode: 'INVALID_MODEL_OUTPUT',
        safeMessage: `Finding at index ${i} has an invalid or empty suggestion.`,
      };
    }

    const sanitizedFinding: ReviewFinding = {
      severity: item.severity as Severity,
      category: item.category as FindingCategory,
      confidence: item.confidence as Confidence,
      filename: matchedFile.filename,
      line: item.line,
      message: sanitizeMultiLine(item.message, MAX_FINDING_TEXT_LENGTH),
      suggestion: sanitizeMultiLine(item.suggestion, MAX_FINDING_TEXT_LENGTH),
      ...(params.agentId ? { agentId: params.agentId } : {}),
      ...(params.promptVersion ? { promptVersion: params.promptVersion } : {}),
    };

    if (sanitizedFinding.line !== null && matchedFile.addedLines.has(sanitizedFinding.line)) {
      anchored.push(sanitizedFinding);
    } else if (unanchored.length < MAX_UNANCHORED_FINDINGS) {
      unanchored.push(sanitizedFinding);
    }
  }

  return {
    ok: true,
    anchored,
    unanchored,
  };
}
