import path from 'node:path';
import { getFileTier } from '../diff/fileFilter';
import { AgentId, ReviewFile } from '../types';

const SQL_OR_SCHEMA_EXTS = new Set<string>(['.sql', '.psql', '.mysql', '.prisma', '.cql', '.hql']);
const DB_PATH_SEGMENTS = new Set<string>([
  'migrations',
  'migration',
  'db',
  'database',
  'schema',
  'schemas',
  'prisma',
  'drizzle',
  'dao',
  'dal',
  'repository',
  'repositories',
  'queries',
]);
const DB_BASENAME_REGEX =
  /(^|[._-])(migration|migrations|schema|schemas|repository|repositories|dao|dal|query|queries|knex|typeorm|sequelize|prisma)([._-]|$)/i;

const UI_A11Y_EXTS = new Set<string>([
  '.html',
  '.htm',
  '.jsx',
  '.tsx',
  '.vue',
  '.svelte',
  '.astro',
  '.erb',
  '.hbs',
  '.ejs',
  '.pug',
  '.njk',
  '.css',
  '.scss',
  '.sass',
  '.less',
]);
const UI_TEMPLATE_SEGMENTS = new Set<string>(['templates', 'views', 'components', 'pages', 'layouts']);
const UI_TEMPLATE_EXTRA_EXTS = new Set<string>(['.php', '.twig', '.svg']);

const CODE_EXTS = new Set<string>([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.java',
  '.rb',
  '.php',
  '.cs',
  '.rs',
  '.kt',
  '.kts',
  '.swift',
  '.scala',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.vue',
  '.svelte',
  '.astro',
  '.sh',
  '.bash',
  '.ps1',
]);

const DOC_EXTS = new Set<string>(['.md', '.mdx', '.txt', '.rst', '.adoc']);
const PURE_STYLE_EXTS = new Set<string>(['.css', '.scss', '.sass', '.less']);
const MARKUP_TEMPLATE_EXTS = new Set<string>([
  '.html',
  '.htm',
  '.erb',
  '.hbs',
  '.ejs',
  '.pug',
  '.njk',
]);

function normalizePathParts(filename: string) {
  const normalized = filename.replace(/\\/g, '/').toLowerCase();
  return {
    normalized,
    base: path.posix.basename(normalized),
    ext: path.posix.extname(normalized),
    segments: normalized.split('/'),
  };
}

function isDocFile(filename: string): boolean {
  const { ext, segments, base } = normalizePathParts(filename);
  return (
    DOC_EXTS.has(ext) ||
    segments.includes('docs') ||
    base === 'license' ||
    base.startsWith('readme') ||
    base.startsWith('changelog')
  );
}

export function isDatabaseRelevantFile(filename: string): boolean {
  if (isDocFile(filename)) {
    return false;
  }
  const { ext, base, segments } = normalizePathParts(filename);
  if (SQL_OR_SCHEMA_EXTS.has(ext)) {
    return true;
  }
  if (segments.some((seg) => DB_PATH_SEGMENTS.has(seg))) {
    return true;
  }
  return DB_BASENAME_REGEX.test(base);
}

export function isAccessibilityRelevantFile(filename: string): boolean {
  if (isDocFile(filename)) {
    return false;
  }
  const { ext, segments } = normalizePathParts(filename);
  if (UI_A11Y_EXTS.has(ext)) {
    return true;
  }
  if (UI_TEMPLATE_EXTRA_EXTS.has(ext) && segments.some((seg) => UI_TEMPLATE_SEGMENTS.has(seg))) {
    return true;
  }
  return false;
}

export function isFileRelevantToAgent(agentId: AgentId, filename: string): boolean {
  const { ext } = normalizePathParts(filename);
  const tier = getFileTier(filename);

  switch (agentId) {
    case 'database':
      return isDatabaseRelevantFile(filename);

    case 'accessibility':
      return isAccessibilityRelevantFile(filename);

    case 'security':
      // Security covers code, configs/infra, SQL (for injection), templates/HTML, and tests; skips pure stylesheets and pure docs.
      return !isDocFile(filename) && !PURE_STYLE_EXTS.has(ext);

    case 'logic-bug':
      // Logic & Bug covers executable application code and tests (excludes docs, static stylesheets, pure SQL schemas, pure markup templates).
      if (isDocFile(filename) || PURE_STYLE_EXTS.has(ext) || SQL_OR_SCHEMA_EXTS.has(ext) || MARKUP_TEMPLATE_EXTS.has(ext)) {
        return false;
      }
      return CODE_EXTS.has(ext) || tier === 1 || tier === 3;

    case 'performance':
      // Performance covers executable application source code (Tier 1), skipping docs, tests, stylesheets, config, and SQL migrations.
      if (
        isDocFile(filename) ||
        PURE_STYLE_EXTS.has(ext) ||
        SQL_OR_SCHEMA_EXTS.has(ext) ||
        MARKUP_TEMPLATE_EXTS.has(ext) ||
        tier !== 1
      ) {
        return false;
      }
      return CODE_EXTS.has(ext) || !ext;

    case 'code-quality':
      // Code Quality covers code, tests, UI templates/styles, and docs, while skipping pure SQL migration scripts.
      return !SQL_OR_SCHEMA_EXTS.has(ext);
  }
}

export function routeFilesForAgent(agentId: AgentId, files: ReviewFile[]): ReviewFile[] {
  return files.filter((file) => isFileRelevantToAgent(agentId, file.filename));
}
