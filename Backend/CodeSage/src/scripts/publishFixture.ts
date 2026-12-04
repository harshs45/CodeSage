import 'dotenv/config';
import { App } from '@octokit/app';
import { Octokit } from '@octokit/rest';
import { buildCheckOutput } from '../checks/checkOutputBuilder';
import { CheckRunPublisher, OpenCheckRunRegistry } from '../checks/checkRunPublisher';
import { createGitHubClients } from '../github';
import { ReviewFinding, ReviewResult } from '../types';

interface CliArgs {
  owner?: string;
  repo?: string;
  sha?: string;
  pr: number;
  file: string;
  findings: number;
  installationId?: number;
}

function parseCliArgs(argv: string[]): CliArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const val = argv[i + 1];
      if (val && !val.startsWith('--')) {
        map.set(key, val);
        i++;
      }
    }
  }

  return {
    owner: map.get('owner')?.trim(),
    repo: map.get('repo')?.trim(),
    sha: map.get('sha')?.trim(),
    pr: Number(map.get('pr') ?? '1'),
    file: map.get('file')?.trim() || 'README.md',
    findings: Number(map.get('findings') ?? '120'),
    installationId: map.has('installation-id')
      ? Number(map.get('installation-id'))
      : undefined,
  };
}

function buildFixtureResult(args: CliArgs): ReviewResult {
  const count = Math.max(0, Math.min(500, Math.floor(args.findings)));
  const severities = ['critical', 'high', 'medium', 'low', 'info'] as const;
  const categories = ['security', 'bug', 'logic', 'performance', 'maintainability'] as const;

  const findings: ReviewFinding[] = Array.from({ length: count }, (_, idx) => ({
    severity: severities[idx % severities.length],
    category: categories[idx % categories.length],
    filename: args.file,
    line: idx + 1,
    message: `Fixture finding #${idx + 1} for batch/annotation verification (synthetic dev test).`,
    suggestion: `// Fixture suggestion #${idx + 1}\nconst verified = true;`,
    confidence: 'medium',
  }));

  return {
    status: 'success',
    headSha: args.sha!,
    findings,
    unanchored: [],
    skippedFiles: [],
    coverage: {
      status: 'FULL',
      filesReceived: 1,
      filesReviewed: 1,
      filesExcludedByPolicy: 0,
      filesSkippedByLimits: 0,
      filesTruncated: 0,
      unparseableFiles: 0,
      hitFileListingCap: false,
      reasons: [],
    },
    model: 'fixture-generator',
  };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.owner || !args.repo || !args.sha) {
    console.error(
      'ERROR: Missing required arguments. Usage: npm run publish:fixture -- --owner <owner> --repo <repo> --sha <headSha> [--findings 120] [--file README.md] [--pr 1] [--installation-id <id>]'
    );
    process.exitCode = 1;
    return;
  }

  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKey = process.env.GITHUB_PRIVATE_KEY?.trim();
  const checkRunName = process.env.CHECK_RUN_NAME?.trim() || 'CodeSage Review';
  const maxAnnotations = Number(process.env.MAX_ANNOTATIONS_PER_RUN ?? '200');

  if (!appId || !privateKey) {
    console.error('ERROR: GITHUB_APP_ID and GITHUB_PRIVATE_KEY must be set in environment.');
    process.exitCode = 1;
    return;
  }

  const normalizedKey = privateKey.replace(/\\n/g, '\n');
  let installationId = args.installationId;
  if (!installationId || !Number.isInteger(installationId) || installationId <= 0) {
    const app = new App({ appId, privateKey: normalizedKey, Octokit });
    const { data } = await app.octokit.rest.apps.getRepoInstallation({
      owner: args.owner,
      repo: args.repo,
    });
    installationId = data.id;
  }

  const { checksClient } = createGitHubClients({ appId, privateKey: normalizedKey });
  const registry = new OpenCheckRunRegistry();
  const publisher = new CheckRunPublisher({
    checksClient,
    registry,
    config: {
      appId,
      checkRunName,
      requestTimeoutMs: Number(process.env.CHECK_RUN_REQUEST_TIMEOUT_MS ?? '15000'),
      publishBudgetMs: Number(process.env.CHECK_RUN_PUBLISH_BUDGET_MS ?? '45000'),
    },
  });

  const deliveryId = `fixture-${Date.now()}`;
  const startOutcome = await publisher.prepareAndStartCheckRun({
    installationId,
    owner: args.owner,
    repo: args.repo,
    repoId: `${args.owner}/${args.repo}`,
    pullNumber: args.pr,
    headSha: args.sha,
    deliveryId,
    isFork: false,
  });

  if (startOutcome.status !== 'created') {
    console.error(`Fixture aborted at startCheckRun: status=${startOutcome.status}`);
    process.exitCode = 1;
    return;
  }

  const fixtureResult = buildFixtureResult(args);
  const ctx = {
    headSha: args.sha,
    model: 'fixture-generator',
    durationMs: 100,
    maxAnnotations,
  };
  const output = buildCheckOutput(fixtureResult, ctx);
  const outcome = await publisher.completeCheckRun({
    checkRunId: startOutcome.checkRunId,
    installationId,
    owner: args.owner,
    repo: args.repo,
    deliveryId,
    output,
    reviewResult: fixtureResult,
    outputContext: ctx,
  });

  console.log(
    `Fixture Check Run finished: status=${outcome.status}, checkRunId=${outcome.checkRunId}, postedAnnotations=${outcome.postedAnnotations}/${outcome.totalAnnotations}`
  );
}

void main();
