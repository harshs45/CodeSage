const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_NEWLINE_REGEX = /[\x00-\x09\x0B-\x1F\x7F-\x9F]/g;

// eslint-disable-next-line no-control-regex
const ALL_CONTROL_CHARS_REGEX = /[\x00-\x1F\x7F-\x9F]/g;

/**
 * Strips Unicode bidi overrides/isolates (U+202A-U+202E, U+2066-U+2069),
 * zero-width / directional marks (U+200B-U+200F, U+061C, U+2060-U+2064, U+FEFF),
 * and soft hyphen (U+00AD).
 */
const BIDI_AND_INVISIBLE_REGEX =
  /[\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

const FORGED_BANNER_LINE_REGEX =
  /^\s*(?:={3,}|-{10,}|status\s*:|review\s+(?:complete|failed|skipped)\s*:|this pr was not successfully reviewed)/i;

const SECRET_PREFIX_PATTERN =
  /\b(gsk_[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{8,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,})/g;

const BEARER_PATTERN = /\bBearer\s+([A-Za-z0-9._~+/=-]{12,})/gi;

const PEM_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g;

export function maskPotentialSecrets(text: string): string {
  let masked = text.replace(PEM_BLOCK_PATTERN, '----****');
  masked = masked.replace(BEARER_PATTERN, (_m, token: string) => `Bearer ${token.slice(0, 4)}****`);
  masked = masked.replace(SECRET_PREFIX_PATTERN, (match) => `${match.slice(0, 4)}****`);
  return masked;
}

/**
 * Shared initial safety pass for logs and GitHub Check Run text:
 * strips ANSI escapes, control characters, and Unicode bidi/invisible characters,
 * then masks apparent secrets.
 */
export function stripUnsafeControls(value: unknown, allowNewlines: boolean): string {
  if (typeof value !== 'string') {
    return '';
  }
  const withoutAnsi = value.replace(ANSI_ESCAPE_REGEX, '');
  const withoutInvisible = withoutAnsi.replace(BIDI_AND_INVISIBLE_REGEX, '');

  const cleaned = allowNewlines
    ? withoutInvisible.replace(/\r\n?/g, '\n').replace(CONTROL_CHARS_EXCEPT_NEWLINE_REGEX, '')
    : withoutInvisible
        .replace(/[\r\n\t]+/g, ' ')
        .replace(ALL_CONTROL_CHARS_REGEX, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

  return maskPotentialSecrets(cleaned);
}

/**
 * Sanitizes single-line untrusted values (filenames, repo names, SHAs, delivery IDs, enum labels)
 * by stripping ANSI escapes, bidi/invisible/control chars, collapsing newlines, masking secrets, and capping length.
 */
export function sanitizeSingleLine(value: unknown, maxLength = 300): string {
  const masked = stripUnsafeControls(value, false);
  if (masked.length <= maxLength) {
    return masked;
  }
  return `${masked.slice(0, Math.max(0, maxLength - 3))}...`;
}

/**
 * Sanitizes multi-line untrusted model output before logging, neutralizing ANSI codes,
 * bidi/invisible/control characters, and lines that imitate CodeSage review banners or status lines.
 */
export function sanitizeMultiLine(value: unknown, maxLength = 1500): string {
  const cleaned = stripUnsafeControls(value, true);
  if (!cleaned) {
    return '';
  }

  const safeLines = cleaned.split('\n').map((line) => {
    const trimmed = line.trimEnd();
    if (FORGED_BANNER_LINE_REGEX.test(trimmed)) {
      return `[sanitized] ${trimmed.trimStart()}`;
    }
    return trimmed;
  });

  const joined = safeLines.join('\n').trim();
  if (joined.length <= maxLength) {
    return joined;
  }
  return `${joined.slice(0, Math.max(0, maxLength - 3))}...`;
}
