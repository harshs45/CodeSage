import { stripUnsafeControls } from '../sanitizer';

const TRUNCATION_SUFFIX = '... [truncated]';

/**
 * Neutralizes untrusted references, links, mentions, raw HTML, and emoji shortcodes.
 * Must be called AFTER `stripUnsafeControls` so inserted neutralizers are never removed.
 */
function neutralizeGitHubActiveTokens(text: string): string {
  let out = text;

  // 1. Escape raw HTML tags and autolinks (<script>, <img ...>, <https://...>, <!-- -->)
  out = out.replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // 2. Neutralize Markdown images ![alt](target) and links [label](target) before bracket escaping
  out = out.replace(/!\[([^\]]*)\]\(([^)]*)\)/g, 'image: $1 ($2)');
  out = out.replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1 ($2)');

  // 3. Escape any remaining square brackets (prevents reference links [text][ref])
  out = out.replace(/\[/g, '\\[').replace(/\]/g, '\\]');

  // 4. Neutralize URLs and dangerous URI schemes / autolinks
  out = out.replace(/\b(https?|ftp):\/\//gi, '$1[://]');
  out = out.replace(/\b(javascript|data|vbscript):/gi, '$1[:]');
  out = out.replace(/\bwww\./gi, 'www[.]');

  // 5. Neutralize @mentions including @org/team
  out = out.replace(
    /(^|[^A-Za-z0-9_])@([A-Za-z0-9_-]+(?:\/[A-Za-z0-9._-]+)?)/g,
    '$1[at]$2'
  );

  // 6. Neutralize GitHub issue / PR references (#123, owner/repo#123) and full commit SHAs
  out = out.replace(/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)/g, '$1[#]$2');
  out = out.replace(/(^|[^A-Za-z0-9_])#(\d+)/g, '$1[#]$2');
  out = out.replace(/\b([0-9a-f]{7})[0-9a-f]{33,57}\b/gi, '$1[sha]');

  // 7. Neutralize emoji shortcodes (:warning:, :white_check_mark:, etc.)
  out = out.replace(/:([A-Za-z0-9_+-]{2,32}):/g, '(emoji:$1)');

  return out;
}

export function truncateWithMarker(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return '';
  }
  if (text.length <= maxLength) {
    return text;
  }
  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return text.slice(0, maxLength);
  }
  return `${text.slice(0, maxLength - TRUNCATION_SUFFIX.length).trimEnd()}${TRUNCATION_SUFFIX}`;
}

/**
 * Sanitizes untrusted text for GitHub Check Run annotations (single-line / compact message).
 */
export function sanitizeAnnotationText(value: unknown, maxLength = 4000): string {
  const initialSafe = stripUnsafeControls(value, false);
  if (!initialSafe) {
    return '';
  }
  const neutralized = neutralizeGitHubActiveTokens(initialSafe);
  const withoutBackticks = neutralized.replace(/`/g, "'");
  return truncateWithMarker(withoutBackticks, maxLength);
}

/**
 * Sanitizes untrusted prose for GitHub Check Run Markdown (`summary` / `text`),
 * neutralizing fake headings, blockquotes, setext rules, HTML, links, images, and mentions.
 */
export function sanitizeMarkdownText(value: unknown, maxLength = 4000): string {
  const initialSafe = stripUnsafeControls(value, true);
  if (!initialSafe) {
    return '';
  }

  let neutralized = neutralizeGitHubActiveTokens(initialSafe);

  // Neutralize fake headings, blockquotes, setext underlines, horizontal rules, and stray backticks
  neutralized = neutralized
    .split('\n')
    .map((line) => {
      let safeLine = line.trimEnd();
      safeLine = safeLine.replace(/^([ \t]*)(#{1,6})\s+/, '$1\\$2 ');
      safeLine = safeLine.replace(/^([ \t]*)(&gt;)/, '$1\\$2');
      safeLine = safeLine.replace(/^([ \t]*)([=-]{3,})[ \t]*$/, '$1\\$2');
      safeLine = safeLine.replace(/^([ \t]*)(\*{3,}|_{3,})[ \t]*$/, '$1\\$2');
      safeLine = safeLine.replace(/`/g, '\\`');
      return safeLine;
    })
    .join('\n')
    .trim();

  return truncateWithMarker(neutralized, maxLength);
}

/**
 * Wraps untrusted code in a fenced code block using a fence strictly longer
 * than any backtick run inside the content, preventing fence breakout.
 */
export function fenceCode(value: unknown, lang = '', maxLength = 4000): string {
  const initialSafe = stripUnsafeControls(value, true);
  const safeBody = truncateWithMarker(initialSafe.trim(), maxLength);
  const safeLang = stripUnsafeControls(lang, false).replace(/[^A-Za-z0-9_+-]/g, '');

  const runs = safeBody.match(/`+/g) ?? [];
  const maxRun = runs.reduce((max, r) => Math.max(max, r.length), 0);
  const fence = '`'.repeat(Math.max(3, maxRun + 1));

  return `${fence}${safeLang}\n${safeBody}\n${fence}`;
}

/**
 * Wraps untrusted text as inline code using a backtick delimiter strictly longer
 * than any backtick run inside the value.
 */
export function inlineCode(value: unknown, maxLength = 300): string {
  const initialSafe = stripUnsafeControls(value, false);
  const safeBody = truncateWithMarker(initialSafe, maxLength);
  const runs = safeBody.match(/`+/g) ?? [];
  const maxRun = runs.reduce((max, r) => Math.max(max, r.length), 0);
  const delim = '`'.repeat(maxRun + 1);
  const needsPadding =
    safeBody.length === 0 || safeBody.startsWith('`') || safeBody.endsWith('`');

  return needsPadding ? `${delim} ${safeBody} ${delim}` : `${delim}${safeBody}${delim}`;
}
