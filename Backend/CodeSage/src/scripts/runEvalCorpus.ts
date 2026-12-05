import 'dotenv/config';
import { createDefaultGroqClient } from '../reviewer/baseReviewer';
import { getSpecialistAgents } from '../reviewer/agents';
import { createGlobalModelLimiter } from '../reviewer/concurrencyLimiter';
import { EVALUATION_CORPUS_CASES, EVALUATION_CORPUS_VERSION } from '../eval/corpus';
import { runEvaluationCorpus } from '../eval/runner';

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const isLive = args.has('--live');

  console.log(`CodeSage Evaluation Corpus (${EVALUATION_CORPUS_VERSION})`);
  console.log(
    `Agents: ${getSpecialistAgents()
      .map((a) => `${a.id}@${a.promptVersion}`)
      .join(', ')}`
  );
  console.log(`Total cases: ${EVALUATION_CORPUS_CASES.length}`);

  if (!isLive) {
    console.log('Dry inventory check (pass --live with GROQ_API_KEY and GROQ_MODEL to run against Groq).');
    for (const c of EVALUATION_CORPUS_CASES) {
      console.log(
        `  - ${c.id} [${c.kind}]: files=${c.files.length}, expectedFindings=${c.expectedFindings.length}`
      );
    }
    return;
  }

  const apiKey = process.env.GROQ_API_KEY?.trim();
  const model = process.env.GROQ_MODEL?.trim();
  if (!apiKey || !model) {
    console.error('GROQ_API_KEY and GROQ_MODEL are required when running with --live.');
    process.exitCode = 1;
    return;
  }

  const client = createDefaultGroqClient(apiKey);
  const limiter = createGlobalModelLimiter(Number(process.env.MAX_CONCURRENT_MODEL_CALLS ?? '2'));

  const summary = await runEvaluationCorpus({
    client,
    config: {
      model,
      useJsonMode: (process.env.GROQ_USE_JSON_MODE ?? 'true').toLowerCase() !== 'false',
      maxFilesPerReview: 30,
      maxCharsPerPatch: 12000,
      maxTotalCharsPerReview: 60000,
      maxUserPromptCharsPerRequest: 10000,
      maxFilesPerRequest: 6,
      maxRequestsPerReview: 12,
      maxConcurrentModelCalls: limiter.getMaxConcurrent(),
      maxReviewTokenBudget: Number(process.env.MAX_REVIEW_TOKEN_BUDGET ?? '24000'),
      maxModelOutputTokens: 4096,
      requestTimeoutMs: 60000,
      reviewDeadlineMs: 180000,
    },
  });

  console.log(
    `Passed cases: ${summary.passedCases}/${summary.totalCases}, Expected findings matched: ${summary.matchedExpectedFindings}/${summary.totalExpectedFindings}`
  );
  for (const c of summary.cases) {
    console.log(
      `  [${c.status.toUpperCase()}] ${c.caseId}: matched=${c.matchedExpected}/${c.totalExpected}, unexpected=${c.unexpectedFindings}`
    );
  }
}

void main();
