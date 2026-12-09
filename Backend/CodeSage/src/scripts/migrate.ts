import 'dotenv/config';
import { loadDatabaseConfig } from '../config';
import { getMigrationStatus, migrateDown, migrateUp } from '../db/migrator';
import { closeDatabasePool, createDatabasePool, redactDatabaseUrl } from '../db/pool';

export type MigrateCommand = 'up' | 'down' | 'status';

export async function runMigrationCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const command = (argv[0] ?? 'status') as MigrateCommand;
  if (command !== 'up' && command !== 'down' && command !== 'status') {
    throw new Error('Usage: migrate.js <up|down|status> [--steps N]');
  }

  let steps = 1;
  const stepsIndex = argv.indexOf('--steps');
  if (stepsIndex !== -1) {
    const parsed = Number(argv[stepsIndex + 1]);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error('Invalid --steps value: expected a positive integer.');
    }
    steps = parsed;
  }

  const dbConfig = loadDatabaseConfig(process.env, { requireDatabaseUrl: true })!;
  console.log(`PostgreSQL target: ${redactDatabaseUrl(dbConfig.databaseUrl)}`);

  const pool = createDatabasePool(dbConfig);
  try {
    if (command === 'up') {
      const res = await migrateUp(pool);
      console.log(
        res.applied.length > 0
          ? `Migrations applied: ${res.applied.join(', ')}`
          : 'Database schema is already up to date.'
      );
      return;
    }

    if (command === 'down') {
      const res = await migrateDown(pool, { steps });
      console.log(
        res.rolledBack.length > 0
          ? `Migrations rolled back: ${res.rolledBack.join(', ')}`
          : 'No applied migrations to roll back.'
      );
      return;
    }

    const status = await getMigrationStatus(pool);
    console.log(
      `Applied (${status.applied.length}): ${status.applied.map((m) => `${m.version}_${m.name}`).join(', ') || 'none'}`
    );
    console.log(
      `Pending (${status.pending.length}): ${status.pending.map((m) => `${m.version}_${m.name}`).join(', ') || 'none'}`
    );
  } finally {
    await closeDatabasePool(pool);
  }
}

if (require.main === module) {
  runMigrationCli().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Migration error: ${msg}`);
    process.exit(1);
  });
}
