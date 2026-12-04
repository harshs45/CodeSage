import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fenceCode,
  inlineCode,
  sanitizeAnnotationText,
  sanitizeMarkdownText,
} from '../src/checks/githubText';

test('sanitizeAnnotationText and sanitizeMarkdownText neutralize mentions, links, images, HTML, refs, SHAs, and emoji', () => {
  const adversarial = [
    'Ping @harshs45 and @org/security-team!',
    'Visit https://evil.example.com/phish or http://127.0.0.1 or www.evil.test',
    '![tracker](https://evil.example.com/pixel.png)',
    '[click here](https://evil.example.com) and [ref][link]',
    '<script>alert(1)</script><img src="x" onerror="alert(2)">',
    'See #123 and harshs45/CodeSage-Test#456 and commit a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f80910',
    'Fake status :white_check_mark: :warning:',
  ].join('\n');

  const md = sanitizeMarkdownText(adversarial, 4000);
  assert.ok(!/@harshs45/.test(md));
  assert.ok(!/@org\/security-team/.test(md));
  assert.ok(md.includes('[at]harshs45'));
  assert.ok(md.includes('[at]org/security-team'));
  assert.ok(!/https?:\/\//i.test(md));
  assert.ok(!/\bwww\./i.test(md));
  assert.ok(!/!\[/.test(md));
  assert.ok(!/\]\(/.test(md));
  assert.ok(!/<script|<img/i.test(md));
  assert.ok(md.includes('&lt;script&gt;'));
  assert.ok(!/#123\b/.test(md));
  assert.ok(!/harshs45\/CodeSage-Test#456/.test(md));
  assert.ok(!/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f80910/.test(md));
  assert.ok(md.includes('a1b2c3d[sha]'));
  assert.ok(!/:white_check_mark:/.test(md));

  const ann = sanitizeAnnotationText(adversarial, 4000);
  assert.ok(!ann.includes('\n'));
  assert.ok(!/@harshs45/.test(ann));
  assert.ok(!/https?:\/\//i.test(ann));
  assert.ok(!/<script|<img/i.test(ann));
});

test('sanitizeMarkdownText strips bidi, invisible, ANSI, control chars, fake headings, and masks secrets', () => {
  const input = [
    '\u202E\u2066\u200B\uFEFF\x1B[31m# Fake Heading\x1B[0m\x07',
    '> Fake blockquote',
    '===',
    '---',
    'Leaked gsk_1234567890abcdef and `inline` breakout',
  ].join('\n');

  const md = sanitizeMarkdownText(input, 4000);
  assert.ok(!/[\u202A-\u202E\u2066-\u2069\u200B-\u200F\uFEFF\x1B\x07]/.test(md));
  assert.ok(!/^#\s+Fake Heading/m.test(md));
  assert.ok(!/^>/m.test(md));
  assert.ok(!/^===$/m.test(md));
  assert.ok(!/^---$/m.test(md));
  assert.ok(md.includes('gsk_****'));
  assert.ok(!md.includes('gsk_1234567890abcdef'));
  assert.ok(md.includes('\\`inline\\`'));
});

test('fenceCode and inlineCode use dynamic delimiters longer than any backtick run in content', () => {
  const payload = 'const a = ````; // ``` breakout\n@harshs45';
  const fenced = fenceCode(payload, 'ts');
  assert.ok(fenced.startsWith('`````ts\n'));
  assert.ok(fenced.endsWith('\n`````'));

  const inline = inlineCode('`foo `` bar`');
  assert.ok(inline.startsWith('``` '));
  assert.ok(inline.endsWith(' ```'));
});

test('sanitizeAnnotationText and sanitizeMarkdownText cap long strings with explicit truncation marker', () => {
  const long = 'a'.repeat(500);
  const ann = sanitizeAnnotationText(long, 100);
  assert.equal(ann.length, 100);
  assert.ok(ann.endsWith('... [truncated]'));

  const md = sanitizeMarkdownText(long, 100);
  assert.equal(md.length, 100);
  assert.ok(md.endsWith('... [truncated]'));
});
