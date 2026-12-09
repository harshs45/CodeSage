import 'dotenv/config';
import { loadDatabaseConfig } from '../config';
import { closeDatabasePool, createDatabasePool, redactDatabaseUrl } from '../db/pool';
import { PgReviewStore } from '../db/reviewRepository';

function parseRequiredPositiveInt(raw: string | undefined, label: string): number {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    throw new Error(`Invalid ${label}: expected a positive integer.`);
  }
  return num;
}

export async function runInspectReviewDbCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (argv.length < 4) {
    throw new Error(
      'Usage: inspectReviewDb.js <installationId> <repositoryId> <pullRequestNumber> <headSha>'
    );
  }

  const installationId = parseRequiredPositiveInt(argv[0], 'installationId');
  const repositoryId = parseRequiredPositiveInt(argv[1], 'repositoryId');
  const pullRequestNumber = parseRequiredPositiveInt(argv[2], 'pullRequestNumber');
  const headSha = argv[3].trim();
  if (!/^[0-9a-fA-F]{40,64}$/.test(headSha)) {
    throw new Error('Invalid headSha: expected 40-64 hex characters.');
  }

  const dbConfig = loadDatabaseConfig(process.env, { requireDatabaseUrl: true })!;
  console.log(`Database: ${redactDatabaseUrl(dbConfig.databaseUrl)}`);

  const pool = createDatabasePool(dbConfig);
  try {
    const store = new PgReviewStore(pool);
    const run = await store.getReviewRunByHeadSha({
      installationId,
      repositoryId,
      pullRequestNumber,
      headSha,
    });
    if (!run) {
      console.log('No persisted review_run found for those tenant/PR/SHA identifiers.');
      return;
    }

    const agents = await store.getAgentRunsForReview({
      installationId,
      reviewRunId: run.id,
    });
    const findings = await store.getConsolidatedFindingsForReview({
      installationId,
      reviewRunId: run.id,
    });

    console.log(
      JSON.stringify(
        {
          reviewRun: {
            id: run.id,
            installationId: run.installationId,
            repositoryId: run.repositoryId,
            prNumber: run.prNumber,
            headSha: run.headSha,
            status: run.status,
            coverageStatus: run.coverageStatus,
            conclusion: run.conclusion,
            checkRunId: run.checkRunId,
            findingsPersistedAt: run.findingsPersistedAt,
            checkRunCompletedAt: run.checkRunCompletedAt,
          },
          agentRuns: agents,
          consolidatedFindings: findings,
        },
        null,
        2
      )
    );
  } finally {
    await closeDatabasePool(pool);
  }
}

if (require.main === module) {
  runInspectReviewDbCli().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`inspect:db error: ${msg}`);
    process.exit(1);
  });
}
