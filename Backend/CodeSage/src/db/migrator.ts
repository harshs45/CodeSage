import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { DatabaseLogger } from './pool';

const MIGRATION_LOCK_KEY = 74829104;
const UP_FILE_REGEX = /^(\d{4,}_[a-zA-Z0-9_]+)\.up\.sql$/;

export interface MigrationDefinition {
  version: string;
  name: string;
  upFilePath: string;
  downFilePath: string;
  upSql: string;
  downSql: string;
  checksum: string;
}

export interface AppliedMigrationRecord {
  version: string;
  name: string;
  checksum: string;
  appliedAt: Date;
}

export interface MigrationRunResult {
  applied: string[];
  rolledBack: string[];
  pending: string[];
}

export function resolveDefaultMigrationsDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../migrations'),
    path.resolve(__dirname, '../../../migrations'),
    path.resolve(process.cwd(), 'migrations'),
    path.resolve(process.cwd(), 'Backend/CodeSage/migrations'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  return candidates[0];
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function loadMigrationsFromDir(
  migrationsDir = resolveDefaultMigrationsDir()
): MigrationDefinition[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  const entries = fs.readdirSync(migrationsDir);
  const definitions: MigrationDefinition[] = [];

  for (const entry of entries) {
    const match = UP_FILE_REGEX.exec(entry);
    if (!match) {
      continue;
    }
    const baseName = match[1];
    const [version, ...nameParts] = baseName.split('_');
    const name = nameParts.join('_') || baseName;
    const upFilePath = path.join(migrationsDir, entry);
    const downFileName = `${baseName}.down.sql`;
    const downFilePath = path.join(migrationsDir, downFileName);

    if (!fs.existsSync(downFilePath)) {
      throw new Error(`Missing paired rollback migration file: ${downFileName}`);
    }

    const upSql = fs.readFileSync(upFilePath, 'utf8');
    const downSql = fs.readFileSync(downFilePath, 'utf8');
    definitions.push({
      version,
      name,
      upFilePath,
      downFilePath,
      upSql,
      downSql,
      checksum: sha256Hex(upSql),
    });
  }

  definitions.sort((a, b) => a.version.localeCompare(b.version, 'en'));
  return definitions;
}

async function ensureSchemaMigrationsTable(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
}

async function listAppliedMigrations(pool: Pool): Promise<AppliedMigrationRecord[]> {
  const result = await pool.query<{
    version: string;
    name: string;
    checksum: string;
    applied_at: Date;
  }>('SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC');

  return result.rows.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum,
    appliedAt: row.applied_at,
  }));
}

async function withMigrationLock<T>(pool: Pool, fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
    client.release();
  }
}

export async function migrateUp(
  pool: Pool,
  options: { migrationsDir?: string; logger?: DatabaseLogger } = {}
): Promise<MigrationRunResult> {
  const migrations = loadMigrationsFromDir(options.migrationsDir);
  const logger = options.logger ?? console;

  return withMigrationLock(pool, async () => {
    await ensureSchemaMigrationsTable(pool);
    const applied = await listAppliedMigrations(pool);
    const appliedByVersion = new Map(applied.map((row) => [row.version, row]));

    for (const migration of migrations) {
      const existing = appliedByVersion.get(migration.version);
      if (existing && existing.checksum !== migration.checksum) {
        throw new Error(
          `Migration checksum mismatch for version ${migration.version} (${migration.name}).`
        );
      }
    }

    const newlyApplied: string[] = [];
    for (const migration of migrations) {
      if (appliedByVersion.has(migration.version)) {
        continue;
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(migration.upSql);
        await client.query(
          'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum]
        );
        await client.query('COMMIT');
        newlyApplied.push(migration.version);
        logger.log(`Applied migration ${migration.version}_${migration.name}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    return {
      applied: newlyApplied,
      rolledBack: [],
      pending: [],
    };
  });
}

export async function migrateDown(
  pool: Pool,
  options: { migrationsDir?: string; steps?: number; logger?: DatabaseLogger } = {}
): Promise<MigrationRunResult> {
  const steps = Math.max(1, options.steps ?? 1);
  const migrations = loadMigrationsFromDir(options.migrationsDir);
  const byVersion = new Map(migrations.map((m) => [m.version, m]));
  const logger = options.logger ?? console;

  return withMigrationLock(pool, async () => {
    await ensureSchemaMigrationsTable(pool);
    const applied = await listAppliedMigrations(pool);
    const toRollback = [...applied].reverse().slice(0, steps);
    const rolledBack: string[] = [];

    for (const record of toRollback) {
      const migration = byVersion.get(record.version);
      if (!migration) {
        throw new Error(
          `Cannot rollback applied migration ${record.version}: definition file not found.`
        );
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(migration.downSql);
        await client.query('DELETE FROM schema_migrations WHERE version = $1', [record.version]);
        await client.query('COMMIT');
        rolledBack.push(record.version);
        logger.log(`Rolled back migration ${record.version}_${record.name}`);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    }

    return {
      applied: [],
      rolledBack,
      pending: migrations
        .filter((m) => !applied.some((a) => a.version === m.version) || rolledBack.includes(m.version))
        .map((m) => m.version),
    };
  });
}

export async function getMigrationStatus(
  pool: Pool,
  options: { migrationsDir?: string } = {}
): Promise<{
  applied: AppliedMigrationRecord[];
  pending: MigrationDefinition[];
}> {
  const migrations = loadMigrationsFromDir(options.migrationsDir);
  await ensureSchemaMigrationsTable(pool);
  const applied = await listAppliedMigrations(pool);
  const appliedVersions = new Set(applied.map((a) => a.version));
  return {
    applied,
    pending: migrations.filter((m) => !appliedVersions.has(m.version)),
  };
}
