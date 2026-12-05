const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const NO_NEWLINE_MARKER = '\\ No newline at end of file';

export interface AnnotatedDiffLine {
  text: string;
  addedLine: number | null;
}

export interface ParsedHunk {
  header: string;
  newStart: number;
  newCount: number;
  annotatedText: string;
  annotatedLines: AnnotatedDiffLine[];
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
  let currentAnnotated: AnnotatedDiffLine[] = [];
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
      annotatedText: [currentHeader, ...currentAnnotated.map((l) => l.text)].join('\n'),
      annotatedLines: currentAnnotated,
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
      currentAnnotated.push({ text: line, addedLine: null });
      continue;
    }

    if (line.startsWith('+')) {
      if (newRemaining <= 0) {
        return { ok: false, reason: `Unexpected added line past hunk boundary in "${currentHeader}"` };
      }
      const content = line.slice(1);
      currentAnnotated.push({ text: `L${newLineNum} + ${content}`, addedLine: newLineNum });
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
      currentAnnotated.push({ text: `     - ${content}`, addedLine: null });
      oldRemaining--;
      continue;
    }

    if (line.startsWith(' ') || (line === '' && oldRemaining > 0 && newRemaining > 0)) {
      if (oldRemaining <= 0 || newRemaining <= 0) {
        return { ok: false, reason: `Unexpected context line past hunk boundary in "${currentHeader}"` };
      }
      const content = line === '' ? '' : line.slice(1);
      currentAnnotated.push({ text: `L${newLineNum}   ${content}`, addedLine: null });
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

export interface PatchChunk {
  annotatedPatch: string;
  addedLines: Set<number>;
  hasTruncatedLine?: boolean;
}

const ADDED_LINE_PREFIX_REGEX = /^L(\d+) \+ /;
const LINE_TRUNCATION_SUFFIX = '... [line truncated]';

/**
 * Splits parsed hunks into non-overlapping chunks fitting within `maxCharsPerChunk`,
 * splitting oversized hunks across line boundaries and capping extreme single lines.
 */
export function splitHunksIntoChunks(hunks: ParsedHunk[], maxCharsPerChunk: number): PatchChunk[] {
  const safeLimit = Math.max(500, maxCharsPerChunk);

  const atomicPieces: Array<{ text: string; addedLines: number[]; hasTruncatedLine: boolean }> = [];
  for (const hunk of hunks) {
    if (hunk.annotatedText.length <= safeLimit) {
      atomicPieces.push({
        text: hunk.annotatedText,
        addedLines: hunk.addedLines,
        hasTruncatedLine: false,
      });
      continue;
    }

    let currentLines: string[] = [hunk.header];
    let currentLen = hunk.header.length;
    let currentAdded: number[] = [];
    let currentTruncated = false;
    const maxSingleLineLen = Math.max(200, safeLimit - hunk.header.length - 1);

    for (const line of hunk.annotatedLines) {
      let lineText = line.text;
      let lineWasTruncated = false;
      if (lineText.length > maxSingleLineLen) {
        lineText = `${lineText.slice(0, Math.max(50, maxSingleLineLen - LINE_TRUNCATION_SUFFIX.length))}${LINE_TRUNCATION_SUFFIX}`;
        lineWasTruncated = true;
      }

      const candidateLen = currentLen + 1 + lineText.length;
      if (currentLines.length > 1 && candidateLen > safeLimit) {
        atomicPieces.push({
          text: currentLines.join('\n'),
          addedLines: currentAdded,
          hasTruncatedLine: currentTruncated,
        });
        currentLines = [hunk.header, lineText];
        currentLen = hunk.header.length + 1 + lineText.length;
        currentAdded = line.addedLine !== null ? [line.addedLine] : [];
        currentTruncated = lineWasTruncated;
      } else {
        currentLines.push(lineText);
        currentLen = candidateLen;
        if (line.addedLine !== null) {
          currentAdded.push(line.addedLine);
        }
        if (lineWasTruncated) {
          currentTruncated = true;
        }
      }
    }

    if (currentLines.length > 1 || atomicPieces.length === 0) {
      atomicPieces.push({
        text: currentLines.join('\n'),
        addedLines: currentAdded,
        hasTruncatedLine: currentTruncated,
      });
    }
  }

  const chunks: PatchChunk[] = [];
  let bufTexts: string[] = [];
  let bufLen = 0;
  let bufAdded = new Set<number>();
  let bufTruncated = false;

  for (const piece of atomicPieces) {
    const sep = bufTexts.length > 0 ? 1 : 0;
    if (bufTexts.length > 0 && bufLen + sep + piece.text.length > safeLimit) {
      chunks.push({
        annotatedPatch: bufTexts.join('\n'),
        addedLines: bufAdded,
        ...(bufTruncated ? { hasTruncatedLine: true } : {}),
      });
      bufTexts = [piece.text];
      bufLen = piece.text.length;
      bufAdded = new Set(piece.addedLines);
      bufTruncated = piece.hasTruncatedLine;
    } else {
      bufTexts.push(piece.text);
      bufLen += sep + piece.text.length;
      for (const line of piece.addedLines) {
        bufAdded.add(line);
      }
      if (piece.hasTruncatedLine) {
        bufTruncated = true;
      }
    }
  }

  if (bufTexts.length > 0) {
    chunks.push({
      annotatedPatch: bufTexts.join('\n'),
      addedLines: bufAdded,
      ...(bufTruncated ? { hasTruncatedLine: true } : {}),
    });
  }

  return chunks;
}

/**
 * Splits an already-annotated patch chunk roughly in half at a line boundary while
 * preserving hunk headers so runtime 413 fallback can retry smaller sub-chunks.
 */
export function splitAnnotatedPatchInHalf(
  annotatedPatch: string,
  allowedAddedLines: Set<number>
): [PatchChunk, PatchChunk] | null {
  const lines = annotatedPatch.split('\n');
  if (lines.length < 3) {
    return null;
  }

  const targetChar = Math.floor(annotatedPatch.length / 2);
  let cumulative = 0;
  let splitIdx = -1;

  for (let i = 0; i < lines.length - 1; i++) {
    cumulative += lines[i].length + (i > 0 ? 1 : 0);
    const hasLeftBody = lines.slice(0, i + 1).some((l) => !HUNK_HEADER_REGEX.test(l));
    const hasRightBody = lines.slice(i + 1).some((l) => !HUNK_HEADER_REGEX.test(l));
    if (hasLeftBody && hasRightBody && cumulative >= targetChar) {
      splitIdx = i + 1;
      break;
    }
  }

  if (splitIdx === -1) {
    for (let i = 1; i < lines.length - 1; i++) {
      const hasLeftBody = lines.slice(0, i).some((l) => !HUNK_HEADER_REGEX.test(l));
      const hasRightBody = lines.slice(i).some((l) => !HUNK_HEADER_REGEX.test(l));
      if (hasLeftBody && hasRightBody) {
        splitIdx = i;
        break;
      }
    }
  }

  if (splitIdx <= 0 || splitIdx >= lines.length) {
    return null;
  }

  const leftLines = lines.slice(0, splitIdx);
  let rightLines = lines.slice(splitIdx);

  if (!HUNK_HEADER_REGEX.test(rightLines[0])) {
    let activeHeader: string | null = null;
    for (let i = splitIdx - 1; i >= 0; i--) {
      if (HUNK_HEADER_REGEX.test(lines[i])) {
        activeHeader = lines[i];
        break;
      }
    }
    if (activeHeader) {
      rightLines = [activeHeader, ...rightLines];
    }
  }

  const leftText = leftLines.join('\n');
  const rightText = rightLines.join('\n');
  if (leftText.length >= annotatedPatch.length || rightText.length >= annotatedPatch.length) {
    return null;
  }

  const collectAdded = (chunkLines: string[]): Set<number> => {
    const added = new Set<number>();
    for (const l of chunkLines) {
      const m = ADDED_LINE_PREFIX_REGEX.exec(l);
      if (m) {
        const lineNum = Number(m[1]);
        if (allowedAddedLines.has(lineNum)) {
          added.add(lineNum);
        }
      }
    }
    return added;
  };

  return [
    { annotatedPatch: leftText, addedLines: collectAdded(leftLines) },
    { annotatedPatch: rightText, addedLines: collectAdded(rightLines) },
  ];
}
