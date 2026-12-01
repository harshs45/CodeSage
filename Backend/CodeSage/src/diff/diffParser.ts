const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

export interface ParsedHunk {
  header: string;
  newStart: number;
  newCount: number;
  annotatedText: string;
  addedLines: number[];
}

export type ParseDiffResult =
  | {
      ok: true;
      hunks: ParsedHunk[];
      addedLines: Set<number>;
      annotatedPatch: string;
    }
  | {
      ok: false;
      reason: string;
    };

/**
 * Parses a unified diff patch into validated hunks, tracking new-side added lines (`+`)
 * and producing a line-number-annotated diff (`L<n> + ...` / `L<n>   ...`) with no numbers
 * on removed (`-`) lines.
 */
export function parseAndAnnotatePatch(patch: string): ParseDiffResult {
  const normalized = patch.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;

  if (trimmedTrailing.trim().length === 0) {
    return { ok: false, reason: 'Empty patch' };
  }

  const lines = trimmedTrailing.split('\n');
  const hunks: ParsedHunk[] = [];
  const allAddedLines = new Set<number>();

  let currentHeader: string | null = null;
  let currentNewStart = 0;
  let currentNewCount = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  let newLineNum = 0;
  let currentAnnotated: string[] = [];
  let currentAdded: number[] = [];

  const finalizeCurrentHunk = (): string | null => {
    if (currentHeader === null) {
      return null;
    }
    if (oldRemaining !== 0 || newRemaining !== 0) {
      return `Hunk line counts mismatch for "${currentHeader}" (remaining old=${oldRemaining}, new=${newRemaining})`;
    }
    hunks.push({
      header: currentHeader,
      newStart: currentNewStart,
      newCount: currentNewCount,
      annotatedText: [currentHeader, ...currentAnnotated].join('\n'),
      addedLines: currentAdded,
    });
    currentHeader = null;
    currentAnnotated = [];
    currentAdded = [];
    return null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Skip optional git file headers if present before first hunk
    if (
      currentHeader === null &&
      (line.startsWith('diff --git ') ||
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file mode ') ||
        line.startsWith('deleted file mode ') ||
        line.startsWith('rename from ') ||
        line.startsWith('rename to ') ||
        line.startsWith('similarity index '))
    ) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_REGEX.exec(line);
    if (hunkMatch) {
      const err = finalizeCurrentHunk();
      if (err) {
        return { ok: false, reason: err };
      }

      const oldCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const newStart = Number(hunkMatch[3]);
      const newCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;

      if (!Number.isInteger(oldCount) || !Number.isInteger(newStart) || !Number.isInteger(newCount)) {
        return { ok: false, reason: `Malformed hunk header: ${line}` };
      }

      currentHeader = line;
      currentNewStart = newStart;
      currentNewCount = newCount;
      oldRemaining = oldCount;
      newRemaining = newCount;
      newLineNum = newStart;
      continue;
    }

    if (currentHeader === null) {
      return { ok: false, reason: 'Unexpected diff content outside hunk header' };
    }

    if (line === NO_NEWLINE_MARKER || line.startsWith('\\ No newline')) {
      currentAnnotated.push(line);
      continue;
    }

    if (line.startsWith('+')) {
      if (newRemaining <= 0) {
        return { ok: false, reason: `Unexpected added line past hunk boundary in "${currentHeader}"` };
      }
      const content = line.slice(1);
      currentAnnotated.push(`L${newLineNum} + ${content}`);
      currentAdded.push(newLineNum);
      allAddedLines.add(newLineNum);
      newLineNum++;
      newRemaining--;
      continue;
    }

    if (line.startsWith('-')) {
      if (oldRemaining <= 0) {
        return { ok: false, reason: `Unexpected removed line past hunk boundary in "${currentHeader}"` };
      }
      const content = line.slice(1);
      currentAnnotated.push(`     - ${content}`);
      oldRemaining--;
      continue;
    }

    if (line.startsWith(' ') || (line === '' && oldRemaining > 0 && newRemaining > 0)) {
      if (oldRemaining <= 0 || newRemaining <= 0) {
        return { ok: false, reason: `Unexpected context line past hunk boundary in "${currentHeader}"` };
      }
      const content = line === '' ? '' : line.slice(1);
      currentAnnotated.push(`L${newLineNum}   ${content}`);
      newLineNum++;
      oldRemaining--;
      newRemaining--;
      continue;
    }

    return { ok: false, reason: `Unrecognized diff line prefix at line ${i + 1}` };
  }

  const finalErr = finalizeCurrentHunk();
  if (finalErr) {
    return { ok: false, reason: finalErr };
  }

  if (hunks.length === 0) {
    return { ok: false, reason: 'No valid diff hunks found' };
  }

  return {
    ok: true,
    hunks,
    addedLines: allAddedLines,
    annotatedPatch: hunks.map((h) => h.annotatedText).join('\n'),
  };
}

/**
 * Truncates an annotated patch cleanly at a hunk boundary so total length <= maxChars.
 * Returns null if even the first hunk exceeds maxChars.
 */
export function truncateAnnotatedHunksToLimit(
  hunks: ParsedHunk[],
  maxChars: number
): { annotatedPatch: string; includedAddedLines: Set<number>; truncated: boolean } | null {
  const includedTexts: string[] = [];
  const includedAddedLines = new Set<number>();
  let totalLength = 0;
  let truncated = false;

  for (let i = 0; i < hunks.length; i++) {
    const hunk = hunks[i];
    const separatorLen = includedTexts.length > 0 ? 1 : 0;
    const candidateLen = totalLength + separatorLen + hunk.annotatedText.length;

    if (candidateLen > maxChars) {
      truncated = true;
      break;
    }

    includedTexts.push(hunk.annotatedText);
    totalLength = candidateLen;
    for (const line of hunk.addedLines) {
      includedAddedLines.add(line);
    }
  }

  if (includedTexts.length === 0) {
    return null;
  }

  return {
    annotatedPatch: includedTexts.join('\n'),
    includedAddedLines,
    truncated,
  };
}
