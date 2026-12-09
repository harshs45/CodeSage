import { parseAndAnnotatePatch } from '../diff/diffParser';
import {
  AggregationMetadata,
  AgentId,
  Confidence,
  FilteredFindingAudit,
  FindingSourceAttribution,
  ReviewFile,
  ReviewFinding,
  Severity,
} from '../types';
import { MAX_UNANCHORED_FINDINGS } from './responseValidator';

const SEVERITY_PRIORITY: Record<Severity, number> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

const CONFIDENCE_PRIORITY: Record<Confidence, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const AGENT_TIEBREAK_PRIORITY: Record<AgentId, number> = {
  security: 1,
  'logic-bug': 2,
  database: 3,
  performance: 4,
  'code-quality': 5,
  accessibility: 6,
};

const STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'in',
  'on',
  'at',
  'to',
  'for',
  'of',
  'is',
  'are',
  'be',
  'with',
  'and',
  'or',
  'by',
  'this',
  'that',
  'it',
  'from',
  'as',
  'can',
  'may',
  'when',
  'if',
  'missing',
  'potential',
  'possible',
]);

const LINE_PROXIMITY_WINDOW = 3;
const SEMANTIC_JACCARD_THRESHOLD = 0.55;
const SEMANTIC_CONTAINMENT_THRESHOLD = 0.75;

export interface AggregationInput {
  anchored: ReviewFinding[];
  unanchored: ReviewFinding[];
  reviewFiles?: ReviewFile[];
  minConfidence?: Confidence;
  unanchoredCap?: number;
}

export interface AggregationOutput {
  findings: ReviewFinding[];
  unanchored: ReviewFinding[];
  metadata: AggregationMetadata;
}

interface NormalizedCandidate {
  finding: ReviewFinding;
  isAnchored: boolean;
  normFile: string;
  normMessage: string;
  tokens: Set<string>;
}

interface FindingCluster {
  isAnchored: boolean;
  normFile: string;
  anchorLine: number | null;
  members: NormalizedCandidate[];
}

function normalizeMessage(message: string): string {
  return message.trim().toLowerCase().replace(/\s+/g, ' ');
}

function tokenizeMessage(message: string): Set<string> {
  const words = message
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
  return new Set(words);
}

function tokenSimilarity(
  a: Set<string>,
  b: Set<string>
): { intersection: number; jaccard: number; containment: number } {
  if (a.size === 0 || b.size === 0) {
    return { intersection: 0, jaccard: 0, containment: 0 };
  }
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection++;
    }
  }
  const union = a.size + b.size - intersection;
  const minSize = Math.min(a.size, b.size);
  return {
    intersection,
    jaccard: union > 0 ? intersection / union : 0,
    containment: minSize > 0 ? intersection / minSize : 0,
  };
}

function agentPriority(agentId?: AgentId): number {
  return agentId ? AGENT_TIEBREAK_PRIORITY[agentId] : 99;
}

function compareCandidatesCanonically(a: NormalizedCandidate, b: NormalizedCandidate): number {
  const fileDiff = a.normFile.localeCompare(b.normFile, 'en');
  if (fileDiff !== 0) return fileDiff;

  const lineA = a.finding.line ?? Number.MAX_SAFE_INTEGER;
  const lineB = b.finding.line ?? Number.MAX_SAFE_INTEGER;
  if (lineA !== lineB) return lineA - lineB;

  const sevDiff = SEVERITY_PRIORITY[b.finding.severity] - SEVERITY_PRIORITY[a.finding.severity];
  if (sevDiff !== 0) return sevDiff;

  const confDiff =
    CONFIDENCE_PRIORITY[b.finding.confidence] - CONFIDENCE_PRIORITY[a.finding.confidence];
  if (confDiff !== 0) return confDiff;

  const catDiff = a.finding.category.localeCompare(b.finding.category, 'en');
  if (catDiff !== 0) return catDiff;

  const msgDiff = a.normMessage.localeCompare(b.normMessage, 'en');
  if (msgDiff !== 0) return msgDiff;

  const agentDiff = agentPriority(a.finding.agentId) - agentPriority(b.finding.agentId);
  if (agentDiff !== 0) return agentDiff;

  const versionDiff = (a.finding.promptVersion ?? '').localeCompare(
    b.finding.promptVersion ?? '',
    'en'
  );
  if (versionDiff !== 0) return versionDiff;

  return a.finding.suggestion.localeCompare(b.finding.suggestion, 'en');
}

function compareConsolidatedFindings(a: ReviewFinding, b: ReviewFinding): number {
  const sevDiff = SEVERITY_PRIORITY[b.severity] - SEVERITY_PRIORITY[a.severity];
  if (sevDiff !== 0) return sevDiff;

  const fileDiff = a.filename.localeCompare(b.filename, 'en');
  if (fileDiff !== 0) return fileDiff;

  const lineA = a.line ?? Number.MAX_SAFE_INTEGER;
  const lineB = b.line ?? Number.MAX_SAFE_INTEGER;
  if (lineA !== lineB) return lineA - lineB;

  const confDiff = CONFIDENCE_PRIORITY[b.confidence] - CONFIDENCE_PRIORITY[a.confidence];
  if (confDiff !== 0) return confDiff;

  const catDiff = a.category.localeCompare(b.category, 'en');
  if (catDiff !== 0) return catDiff;

  return normalizeMessage(a.message).localeCompare(normalizeMessage(b.message), 'en');
}

function areCandidatesMergeable(cluster: FindingCluster, candidate: NormalizedCandidate): boolean {
  if (cluster.isAnchored !== candidate.isAnchored || cluster.normFile !== candidate.normFile) {
    return false;
  }

  if (cluster.isAnchored) {
    const clusterLine = cluster.anchorLine;
    const candLine = candidate.finding.line;
    if (clusterLine === null || candLine === null) {
      return false;
    }
    if (Math.abs(clusterLine - candLine) > LINE_PROXIMITY_WINDOW) {
      return false;
    }
  }

  for (const existing of cluster.members) {
    // Exact normalized message match on the same line (or same unanchored file)
    if (
      existing.normMessage === candidate.normMessage &&
      existing.finding.line === candidate.finding.line
    ) {
      return true;
    }

    // Semantic overlap within close line window
    const sim = tokenSimilarity(existing.tokens, candidate.tokens);
    const strongSemanticMatch =
      sim.jaccard >= SEMANTIC_JACCARD_THRESHOLD ||
      (sim.containment >= SEMANTIC_CONTAINMENT_THRESHOLD && sim.intersection >= 3);

    if (strongSemanticMatch) {
      return true;
    }

    // Same-line conflicting remediation targeting the same construct
    if (
      existing.finding.line !== null &&
      existing.finding.line === candidate.finding.line &&
      sim.intersection >= 3 &&
      sim.containment >= 0.45 &&
      hasSuggestionPolarityConflict(existing.finding.suggestion, candidate.finding.suggestion)
    ) {
      return true;
    }
  }

  return false;
}

function hasSuggestionPolarityConflict(a: string, b: string): boolean {
  const normA = a.toLowerCase();
  const normB = b.toLowerCase();
  const forbidA = /\b(do not|never|remove|avoid|disable)\b/.test(normA);
  const requireA = /\b(always use|must keep|do not remove|enable)\b/.test(normA);
  const forbidB = /\b(do not|never|remove|avoid|disable)\b/.test(normB);
  const requireB = /\b(always use|must keep|do not remove|enable)\b/.test(normB);
  return (forbidA && requireB) || (forbidB && requireA);
}

function consolidateCluster(cluster: FindingCluster): ReviewFinding {
  const orderedMembers = [...cluster.members].sort(compareCandidatesCanonically);

  // Pick highest severity, then confidence, then specialist priority.
  const primary = orderedMembers.reduce((best, current) => {
    const sevDiff =
      SEVERITY_PRIORITY[current.finding.severity] - SEVERITY_PRIORITY[best.finding.severity];
    if (sevDiff !== 0) return sevDiff > 0 ? current : best;

    const confDiff =
      CONFIDENCE_PRIORITY[current.finding.confidence] - CONFIDENCE_PRIORITY[best.finding.confidence];
    if (confDiff !== 0) return confDiff > 0 ? current : best;

    const agentDiff =
      agentPriority(current.finding.agentId) - agentPriority(best.finding.agentId);
    if (agentDiff !== 0) return agentDiff < 0 ? current : best;

    return compareCandidatesCanonically(current, best) < 0 ? current : best;
  }, orderedMembers[0]);

  const severities = orderedMembers.map((m) => SEVERITY_PRIORITY[m.finding.severity]);
  const maxSeverityRank = Math.max(...severities);
  const minSeverityRank = Math.min(...severities);

  let suggestionPolarityConflict = false;
  for (let i = 0; i < orderedMembers.length && !suggestionPolarityConflict; i++) {
    for (let j = i + 1; j < orderedMembers.length; j++) {
      if (
        hasSuggestionPolarityConflict(
          orderedMembers[i].finding.suggestion,
          orderedMembers[j].finding.suggestion
        )
      ) {
        suggestionPolarityConflict = true;
        break;
      }
    }
  }

  const distinctAgents = new Set(
    orderedMembers
      .map((m) => m.finding.agentId)
      .filter((id): id is AgentId => id !== undefined)
  );
  const hasSeveritySpreadConflict = distinctAgents.size > 1 && maxSeverityRank - minSeverityRank >= 2;
  const hasConflict = hasSeveritySpreadConflict || suggestionPolarityConflict;

  // Conservative confidence: never inflate above the highest actual source confidence.
  // If conflicting, bound conservatively to the lowest source confidence in the cluster.
  const minConfidence = orderedMembers.reduce<Confidence>(
    (acc, m) =>
      CONFIDENCE_PRIORITY[m.finding.confidence] < CONFIDENCE_PRIORITY[acc]
        ? m.finding.confidence
        : acc,
    orderedMembers[0].finding.confidence
  );
  const maxConfidence = orderedMembers.reduce<Confidence>(
    (acc, m) =>
      CONFIDENCE_PRIORITY[m.finding.confidence] > CONFIDENCE_PRIORITY[acc]
        ? m.finding.confidence
        : acc,
    orderedMembers[0].finding.confidence
  );
  const resolvedConfidence: Confidence = hasConflict ? minConfidence : maxConfidence;

  let conflictNote: string | undefined;
  if (hasConflict) {
    const details = orderedMembers.map(
      (m) => `${m.finding.agentId ?? 'agent'}:${m.finding.severity}/${m.finding.confidence}`
    );
    const reason = suggestionPolarityConflict
      ? 'Conflicting remediation recommendations'
      : 'Severity disagreement across agents';
    conflictNote = `${reason} (${details.join(', ')}); kept highest-visibility severity conservatively.`;
  }

  const sources: FindingSourceAttribution[] = orderedMembers
    .filter((m): m is NormalizedCandidate & { finding: ReviewFinding & { agentId: AgentId } } =>
      m.finding.agentId !== undefined
    )
    .map((m) => ({
      agentId: m.finding.agentId,
      promptVersion: m.finding.promptVersion ?? `${m.finding.agentId}-unknown`,
      severity: m.finding.severity,
      confidence: m.finding.confidence,
      category: m.finding.category,
      line: m.finding.line,
      message: m.finding.message,
      suggestion: m.finding.suggestion,
    }))
    .sort((a, b) => {
      const aDiff = agentPriority(a.agentId) - agentPriority(b.agentId);
      if (aDiff !== 0) return aDiff;
      const vDiff = a.promptVersion.localeCompare(b.promptVersion, 'en');
      if (vDiff !== 0) return vDiff;
      return a.message.localeCompare(b.message, 'en');
    });

  const agreementCount = distinctAgents.size > 0 ? distinctAgents.size : 1;

  return {
    severity: primary.finding.severity,
    category: primary.finding.category,
    filename: primary.finding.filename,
    line: cluster.isAnchored ? primary.finding.line : null,
    message: primary.finding.message,
    suggestion: primary.finding.suggestion,
    confidence: resolvedConfidence,
    ...(primary.finding.agentId ? { agentId: primary.finding.agentId } : {}),
    ...(primary.finding.promptVersion ? { promptVersion: primary.finding.promptVersion } : {}),
    ...(sources.length > 0 ? { sources } : {}),
    agreementCount,
    hasConflict,
    ...(conflictNote ? { conflictNote } : {}),
  };
}

function buildAddedLinesByFile(
  reviewFiles: ReviewFile[]
): { allowedFiles: Set<string>; addedLinesByFile: Map<string, Set<number>> } {
  const allowedFiles = new Set<string>();
  const addedLinesByFile = new Map<string, Set<number>>();

  for (const file of reviewFiles) {
    const norm = file.filename.trim();
    allowedFiles.add(norm);
    if (file.patch) {
      const parsed = parseAndAnnotatePatch(file.patch);
      if (parsed.ok) {
        addedLinesByFile.set(norm, parsed.addedLines);
      }
    }
  }

  return { allowedFiles, addedLinesByFile };
}

/**
 * Deterministic, order-independent, zero-AI finding aggregator with provenance preservation,
 * conservative confidence/conflict handling, and post-merge file/line revalidation.
 */
export function aggregateReviewFindings(input: AggregationInput): AggregationOutput {
  const minConfidence = input.minConfidence ?? 'low';
  const minConfRank = CONFIDENCE_PRIORITY[minConfidence];
  const unanchoredCap = Math.max(0, input.unanchoredCap ?? MAX_UNANCHORED_FINDINGS);

  const fileIndex = input.reviewFiles ? buildAddedLinesByFile(input.reviewFiles) : null;
  const filteredFindings: FilteredFindingAudit[] = [];
  let droppedInvalidFileCount = 0;
  let revalidatedToUnanchoredCount = 0;

  const anchoredCandidates: NormalizedCandidate[] = [];
  const unanchoredCandidates: NormalizedCandidate[] = [];

  const acceptCandidate = (raw: ReviewFinding, initiallyAnchored: boolean) => {
    const normFile = raw.filename.trim();
    let isAnchored = initiallyAnchored && raw.line !== null && Number.isInteger(raw.line) && raw.line >= 1;
    let effectiveLine = isAnchored ? raw.line : null;

    if (fileIndex) {
      if (!fileIndex.allowedFiles.has(normFile)) {
        droppedInvalidFileCount++;
        filteredFindings.push({
          ...(raw.agentId ? { agentId: raw.agentId } : {}),
          ...(raw.promptVersion ? { promptVersion: raw.promptVersion } : {}),
          filename: raw.filename,
          line: raw.line,
          severity: raw.severity,
          confidence: raw.confidence,
          category: raw.category,
          reason: 'invalid_filename',
        });
        return;
      }

      if (isAnchored && effectiveLine !== null) {
        const addedLines = fileIndex.addedLinesByFile.get(normFile);
        if (!addedLines || !addedLines.has(effectiveLine)) {
          isAnchored = false;
          effectiveLine = null;
          revalidatedToUnanchoredCount++;
        }
      }
    }

    if (CONFIDENCE_PRIORITY[raw.confidence] < minConfRank) {
      filteredFindings.push({
        ...(raw.agentId ? { agentId: raw.agentId } : {}),
        ...(raw.promptVersion ? { promptVersion: raw.promptVersion } : {}),
        filename: raw.filename,
        line: effectiveLine,
        severity: raw.severity,
        confidence: raw.confidence,
        category: raw.category,
        reason: 'below_confidence_threshold',
      });
      return;
    }

    const normalized: ReviewFinding = {
      ...raw,
      filename: normFile,
      line: effectiveLine,
    };
    const candidate: NormalizedCandidate = {
      finding: normalized,
      isAnchored,
      normFile,
      normMessage: normalizeMessage(normalized.message),
      tokens: tokenizeMessage(normalized.message),
    };

    if (isAnchored) {
      anchoredCandidates.push(candidate);
    } else {
      unanchoredCandidates.push(candidate);
    }
  };

  for (const f of input.anchored) {
    acceptCandidate(f, true);
  }
  for (const f of input.unanchored) {
    acceptCandidate(f, false);
  }

  const clusterCandidates = (candidates: NormalizedCandidate[], isAnchored: boolean): ReviewFinding[] => {
    const sorted = [...candidates].sort(compareCandidatesCanonically);
    const clusters: FindingCluster[] = [];

    for (const candidate of sorted) {
      const targetCluster = clusters.find((c) => areCandidatesMergeable(c, candidate));
      if (targetCluster) {
        targetCluster.members.push(candidate);
      } else {
        clusters.push({
          isAnchored,
          normFile: candidate.normFile,
          anchorLine: candidate.finding.line,
          members: [candidate],
        });
      }
    }

    return clusters.map(consolidateCluster).sort(compareConsolidatedFindings);
  };

  const consolidatedAnchored = clusterCandidates(anchoredCandidates, true);
  const consolidatedUnanchoredAll = clusterCandidates(unanchoredCandidates, false);
  const consolidatedUnanchored = consolidatedUnanchoredAll.slice(0, unanchoredCap);

  if (consolidatedUnanchoredAll.length > unanchoredCap) {
    for (const overflow of consolidatedUnanchoredAll.slice(unanchoredCap)) {
      filteredFindings.push({
        ...(overflow.agentId ? { agentId: overflow.agentId } : {}),
        ...(overflow.promptVersion ? { promptVersion: overflow.promptVersion } : {}),
        filename: overflow.filename,
        line: overflow.line,
        severity: overflow.severity,
        confidence: overflow.confidence,
        category: overflow.category,
        reason: 'unanchored_cap',
      });
    }
  }

  const conflictCount =
    consolidatedAnchored.filter((f) => f.hasConflict).length +
    consolidatedUnanchored.filter((f) => f.hasConflict).length;

  return {
    findings: consolidatedAnchored,
    unanchored: consolidatedUnanchored,
    metadata: {
      rawFindingsCount: input.anchored.length + input.unanchored.length,
      consolidatedFindingsCount: consolidatedAnchored.length + consolidatedUnanchored.length,
      filteredOutCount: filteredFindings.length,
      revalidatedToUnanchoredCount,
      droppedInvalidFileCount,
      conflictCount,
      filteredFindings,
    },
  };
}
