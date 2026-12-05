import { AgentId, ReviewFinding, ReviewResult } from '../types';
import { getSpecialistAgents } from '../reviewer/agents';
import { GroqCompletionClient } from '../reviewer/baseReviewer';
import { ReviewAgentConfig, runPullRequestReview } from '../reviewer/reviewAgent';
import {
  EVALUATION_CORPUS_CASES,
  EVALUATION_CORPUS_VERSION,
  EvaluationCorpusCase,
  ExpectedCorpusFinding,
} from './corpus';

export interface CorpusCaseResult {
  caseId: string;
  status: 'passed' | 'failed';
  matchedExpected: number;
  totalExpected: number;
  unexpectedFindings: number;
  missingExpected: ExpectedCorpusFinding[];
  falsePositivesOnQuietAgents: ReviewFinding[];
  notApplicableMismatches: AgentId[];
  reviewResult: ReviewResult;
}

export interface CorpusEvaluationSummary {
  corpusVersion: string;
  model: string;
  promptVersions: Record<string, string>;
  totalCases: number;
  passedCases: number;
  totalExpectedFindings: number;
  matchedExpectedFindings: number;
  totalUnexpectedFindings: number;
  cases: CorpusCaseResult[];
}

function findingMatchesExpectation(
  actual: ReviewFinding,
  expected: ExpectedCorpusFinding
): boolean {
  if (actual.agentId !== expected.agentId) return false;
  if (actual.category !== expected.category) return false;
  if (actual.filename !== expected.filename) return false;
  if (expected.line !== null && actual.line !== expected.line) return false;
  return actual.message.toLowerCase().includes(expected.messageIncludes.toLowerCase());
}

export async function runEvaluationCorpus(options: {
  client: GroqCompletionClient;
  config: ReviewAgentConfig;
  cases?: readonly EvaluationCorpusCase[];
}): Promise<CorpusEvaluationSummary> {
  const cases = options.cases ?? EVALUATION_CORPUS_CASES;
  const promptVersions: Record<string, string> = {};
  for (const agent of getSpecialistAgents(options.config.agentIds)) {
    promptVersions[agent.id] = agent.promptVersion;
  }

  const results: CorpusCaseResult[] = [];
  let passedCases = 0;
  let totalExpectedFindings = 0;
  let matchedExpectedFindings = 0;
  let totalUnexpectedFindings = 0;

  for (const sample of cases) {
    const reviewResult = await runPullRequestReview(
      {
        owner: 'codesage-eval',
        repo: 'eval-corpus',
        pull_number: 1,
        title: sample.title,
        headSha: `eval-${sample.id}`,
        files: sample.files,
      },
      {
        headSha: `eval-${sample.id}`,
        config: options.config,
        client: options.client,
      }
    );

    if (reviewResult.status !== 'success') {
      totalExpectedFindings += sample.expectedFindings.length;
      results.push({
        caseId: sample.id,
        status: 'failed',
        matchedExpected: 0,
        totalExpected: sample.expectedFindings.length,
        unexpectedFindings: 0,
        missingExpected: [...sample.expectedFindings],
        falsePositivesOnQuietAgents: [],
        notApplicableMismatches: [],
        reviewResult,
      });
      continue;
    }

    const allActual = [...reviewResult.findings, ...reviewResult.unanchored];
    const missingExpected: ExpectedCorpusFinding[] = [];
    let matched = 0;

    for (const exp of sample.expectedFindings) {
      const hit = allActual.some((act) => findingMatchesExpectation(act, exp));
      if (hit) {
        matched++;
      } else {
        missingExpected.push(exp);
      }
    }

    const quietSet = new Set(sample.expectedQuietAgents);
    const falsePositivesOnQuietAgents = allActual.filter(
      (f) => f.agentId !== undefined && quietSet.has(f.agentId)
    );

    const notApplicableMismatches: AgentId[] = [];
    if (sample.expectedNotApplicableAgents && reviewResult.agentReports) {
      const reportMap = new Map(reviewResult.agentReports.map((r) => [r.agentId, r]));
      for (const naAgent of sample.expectedNotApplicableAgents) {
        if (reportMap.get(naAgent)?.status !== 'not_applicable') {
          notApplicableMismatches.push(naAgent);
        }
      }
    }

    const unexpectedCount =
      falsePositivesOnQuietAgents.length +
      Math.max(0, allActual.length - matched - falsePositivesOnQuietAgents.length);

    const casePassed =
      missingExpected.length === 0 &&
      falsePositivesOnQuietAgents.length === 0 &&
      notApplicableMismatches.length === 0;

    if (casePassed) {
      passedCases++;
    }

    totalExpectedFindings += sample.expectedFindings.length;
    matchedExpectedFindings += matched;
    totalUnexpectedFindings += unexpectedCount;

    results.push({
      caseId: sample.id,
      status: casePassed ? 'passed' : 'failed',
      matchedExpected: matched,
      totalExpected: sample.expectedFindings.length,
      unexpectedFindings: unexpectedCount,
      missingExpected,
      falsePositivesOnQuietAgents,
      notApplicableMismatches,
      reviewResult,
    });
  }

  return {
    corpusVersion: EVALUATION_CORPUS_VERSION,
    model: options.config.model,
    promptVersions,
    totalCases: cases.length,
    passedCases,
    totalExpectedFindings,
    matchedExpectedFindings,
    totalUnexpectedFindings,
    cases: results,
  };
}
