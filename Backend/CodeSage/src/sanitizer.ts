const ANSI_ESCAPE_REGEX =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_EXCEPT_NEWLINE_REGEX = /[\x00-\x09\x0B-\x1F\x7F-\x9F]/g;

// eslint-disable-next-line no-control-regex
const ALL_CONTROL_CHARS_REGEX = /[\x00-\x1F\x7F-\x9F]/g;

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
 * Sanitizes single-line untrusted values (filenames, repo names, SHAs, delivery IDs, enum labels)
 * by stripping ANSI escapes, collapsing newlines/control chars, masking secrets, and capping length.
 */
export function sanitizeSingleLine(value: unknown, maxLength = 300): string {
  if (typeof value !== 'string') {
    return '';
  }
  const withoutAnsi = value.replace(ANSI_ESCAPE_REGEX, '');
  const collapsed = withoutAnsi
    .replace(/[\r\n\t]+/g, ' ')
    .replace(ALL_CONTROL_CHARS_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const masked = maskPotentialSecrets(collapsed);
  if (masked.length <= maxLength) {
    return masked;
  }
  return `${masked.slice(0, Math.max(0, maxLength - 3))}...`;
}

/**
 * Sanitizes multi-line untrusted model output before logging, neutralizing ANSI codes,
 * control characters, and lines that imitate CodeSage review banners or status lines.
 */
export function sanitizeMultiLine(value: unknown, maxLength = 1500): string {
  if (typeof value !== 'string') {
    return '';
  }
  const withoutAnsi = value.replace(ANSI_ESCAPE_REGEX, '');
  const normalizedNewlines = withoutAnsi.replace(/\r\n?/g, '\n');
  const withoutControls = normalizedNewlines.replace(CONTROL_CHARS_EXCEPT_NEWLINE_REGEX, '');

  const safeLines = withoutControls.split('\n').map((line) => {
    const trimmed = line.trimEnd();
    if (FORGED_BANNER_LINE_REGEX.test(trimmed)) {
      return `[sanitized] ${trimmed.trimStart()}`;
    }
    return trimmed;
  });

  const joined = maskPotentialSecrets(safeLines.join('\n').trim());
  if (joined.length <= maxLength) {
    return joined;
  }
  return `${joined.slice(0, Math.max(0, maxLength - 3))}...`;
}
