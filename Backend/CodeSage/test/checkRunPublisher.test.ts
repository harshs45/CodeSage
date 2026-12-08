import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCheckOutput,
  PREVIOUS_INTERRUPTED_TITLE,
} from '../src/checks/checkOutputBuilder';
import {
  CheckRunPublisher,
  OpenCheckRunRegistry,
} from '../src/checks/checkRunPublisher';
import { GitHubChecksClient, RemoteAnnotation, RemoteCheckRun } from '../src/github';
import { ReviewFinding, ReviewResult } from '../src/types';

function makeResult(annotationCount: number): Extract<ReviewResult, { status: 'success' }> {
  const findings: ReviewFinding[] = Array.from({ length: annotationCount }, (_, idx) => ({
    severity: 'medium',
    category: 'bug',
    filename: 'src/a.ts',
    line: idx + 1,
    message: `Issue ${idx + 1}`,
    suggestion: 'Fix it',
    confidence: 'high',
  }));
  return {
    status: 'success',
    headSha: 'abc123456789',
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
    model: 'openai/gpt-oss-120b',
  };
}

function createMockChecksClient(initialRuns: RemoteCheckRun[] = []) {
  let nextId = 100;
  const runs = [...initialRuns];
  const storedAnnotations = new Map<number, RemoteAnnotation[]>();
  const updateCalls: Array<{
    checkRunId: number;
    status: string;
    conclusion?: string;
    title: string;
    annotationBatchSize: number;
  }> = [];

  const client: GitHubChecksClient = {
    async listCheckRunsForRef() {
      return runs;
    },
    async createCheckRun(params) {
      const id = nextId++;
      runs.push({
        id,
        name: params.name,
        status: params.status,
        conclusion: params.conclusion ?? null,
        appId: 4737427,
        title: params.output?.title ?? null,
        annotationCount: 0,
      });
      storedAnnotations.set(id, []);
      return { id };
    },
    async updateCheckRun(params) {
      const batch = params.output.annotations ?? [];
      updateCalls.push({
        checkRunId: params.checkRunId,
        status: params.status,
        conclusion: params.conclusion,
        title: params.output.title,
        annotationBatchSize: batch.length,
      });
      const existing = storedAnnotations.get(params.checkRunId) ?? [];
      for (const ann of batch) {
        existing.push({
          path: ann.path,
          start_line: ann.start_line,
          end_line: ann.end_line,
          annotation_level: ann.annotation_level,
          title: ann.title,
          message: ann.message,
        });
      }
      storedAnnotations.set(params.checkRunId, existing);
    },
    async listCheckRunAnnotations(params) {
      return storedAnnotations.get(params.checkRunId) ?? [];
    },
  };

  return { client, storedAnnotations, updateCalls, runs };
}

test('CheckRunPublisher enforces existing-run rules (already reviewed, orphan closed, failed not reused)', async () => {
  const registry = new OpenCheckRunRegistry();
  const logs: string[] = [];

  // 1. Completed REVIEW COMPLETE run -> skipped as already_reviewed
  const mock1 = createMockChecksClient([
    {
      id: 50,
      name: 'CodeSage Review',
      status: 'completed',
      conclusion: 'success',
      appId: 4737427,
      title: 'REVIEW COMPLETE: 0 findings',
      annotationCount: 0,
    },
  ]);
  const pub1 = new CheckRunPublisher({
    checksClient: mock1.client,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
      sleepFn: async () => {},
    },
    logger: { log: (m) => logs.push(m), error: () => {} },
  });
  const start1 = await pub1.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-1',
    isFork: false,
  });
  assert.equal(start1.status, 'already_reviewed');
  assert.ok(logs.some((l) => l.includes('ALREADY REVIEWED for abc1234')));

  // 2. Orphan in_progress run closed + completed failed run ignored -> new run created
  const mock2 = createMockChecksClient([
    {
      id: 60,
      name: 'CodeSage Review',
      status: 'completed',
      conclusion: 'failure',
      appId: 4737427,
      title: 'REVIEW FAILED: timeout',
      annotationCount: 0,
    },
    {
      id: 61,
      name: 'CodeSage Review',
      status: 'in_progress',
      conclusion: null,
      appId: 4737427,
      title: 'Review in progress',
      annotationCount: 0,
    },
  ]);
  const pub2 = new CheckRunPublisher({
    checksClient: mock2.client,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
      sleepFn: async () => {},
    },
    logger: { log: () => {}, error: () => {} },
  });
  const start2 = await pub2.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-2',
    isFork: false,
  });
  assert.equal(start2.status, 'created');
  assert.equal(mock2.updateCalls[0].checkRunId, 61);
  assert.equal(mock2.updateCalls[0].title, PREVIOUS_INTERRUPTED_TITLE);
  assert.equal(mock2.updateCalls[0].conclusion, 'failure');
});

test('CheckRunPublisher retries 5xx and reconciles ambiguous timeout without duplicating annotations', async () => {
  const registry = new OpenCheckRunRegistry();
  const mock = createMockChecksClient();
  let updateCallIdx = 0;

  const flakyClient: GitHubChecksClient = {
    ...mock.client,
    async updateCheckRun(params) {
      updateCallIdx++;
      if (updateCallIdx === 1) {
        // 5xx proves batch 1 was NOT applied
        const err = Object.assign(new Error('Bad Gateway'), { status: 502 });
        throw err;
      }
      if (updateCallIdx === 3) {
        // Batch 2 applied on server, then connection reset -> ambiguous!
        await mock.client.updateCheckRun(params);
        const netErr = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        throw netErr;
      }
      return mock.client.updateCheckRun(params);
    },
  };

  const publisher = new CheckRunPublisher({
    checksClient: flakyClient,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
      sleepFn: async () => {},
      randomFn: () => 0,
    },
    logger: { log: () => {}, error: () => {} },
  });

  const start = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-reconcile',
    isFork: false,
  });
  assert.equal(start.status, 'created');
  if (start.status !== 'created') return;

  const result = makeResult(120);
  const ctx = { headSha: 'abc123456789', model: 'm', durationMs: 1000, maxAnnotations: 200 };
  const out = buildCheckOutput(result, ctx);

  const outcome = await publisher.completeCheckRun({
    checkRunId: start.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-reconcile',
    output: out,
    reviewResult: result,
    outputContext: ctx,
  });

  assert.equal(outcome.status, 'published');
  assert.equal(outcome.postedAnnotations, 120);
  // Stored annotations must have NO duplicates (50 + 50 + 20 = 120)
  assert.equal(mock.storedAnnotations.get(start.checkRunId)?.length, 120);
  // Final completion call had status=completed and 0 annotations
  const lastUpdate = mock.updateCalls[mock.updateCalls.length - 1];
  assert.equal(lastUpdate.status, 'completed');
  assert.equal(lastUpdate.conclusion, 'neutral');
  assert.equal(lastUpdate.annotationBatchSize, 0);
  assert.equal(registry.size(), 0);
});

test('CheckRunPublisher completes run with failure on retry exhaustion and logs CHECK_ANNOTATIONS_PARTIAL', async () => {
  const registry = new OpenCheckRunRegistry();
  const mock = createMockChecksClient();
  const errors: string[] = [];

  const failingBatchClient: GitHubChecksClient = {
    ...mock.client,
    async updateCheckRun(params) {
      if (params.status === 'in_progress' && (params.output.annotations?.length ?? 0) > 0) {
        const err = Object.assign(new Error('Service Unavailable'), { status: 503 });
        throw err;
      }
      return mock.client.updateCheckRun(params);
    },
  };

  const publisher = new CheckRunPublisher({
    checksClient: failingBatchClient,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
      sleepFn: async () => {},
      randomFn: () => 0,
    },
    logger: { log: () => {}, error: (m) => errors.push(m) },
  });

  const start = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-partial',
    isFork: false,
  });
  if (start.status !== 'created') throw new Error('Expected created');

  const result = makeResult(10);
  const ctx = { headSha: 'abc123456789', model: 'm', durationMs: 1000 };
  const outcome = await publisher.completeCheckRun({
    checkRunId: start.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-partial',
    output: buildCheckOutput(result, ctx),
    reviewResult: result,
    outputContext: ctx,
  });

  assert.equal(outcome.status, 'partial');
  assert.equal(outcome.postedAnnotations, 0);
  assert.ok(errors.some((e) => e.includes('CHECK_ANNOTATIONS_PARTIAL')));
  const last = mock.updateCalls[mock.updateCalls.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.conclusion, 'failure');
  assert.equal(registry.size(), 0);
});

test('CheckRunPublisher handles 403 permission denied, 422 fork SHA rejection, 401 re-auth, and shutdown completion', async () => {
  const registry = new OpenCheckRunRegistry();
  const errors: string[] = [];

  // 403 permission denied
  const pub403 = new CheckRunPublisher({
    checksClient: {
      async listCheckRunsForRef() {
        return [];
      },
      async createCheckRun() {
        throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      },
      async updateCheckRun() {},
      async listCheckRunAnnotations() {
        return [];
      },
    },
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: (m) => errors.push(m) },
  });

  const res403 = await pub403.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-403',
    isFork: false,
  });
  assert.equal(res403.status, 'permission_denied');
  assert.ok(errors.some((e) => e.includes('CHECK_RUN_PERMISSION_DENIED')));

  // 422 fork SHA rejection
  const pubFork = new CheckRunPublisher({
    checksClient: {
      async listCheckRunsForRef() {
        return [];
      },
      async createCheckRun() {
        throw Object.assign(new Error('Unprocessable Entity'), { status: 422 });
      },
      async updateCheckRun() {},
      async listCheckRunAnnotations() {
        return [];
      },
    },
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: (m) => errors.push(m) },
  });
  const resFork = await pubFork.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-fork',
    isFork: true,
  });
  assert.equal(resFork.status, 'rejected_fork');
  assert.ok(errors.some((e) => e.includes('CHECK_RUN_REJECTED_FORK')));

  // 401 re-auth + shutdown completion
  const mock = createMockChecksClient();
  let createCalls = 0;
  const reauthClient: GitHubChecksClient = {
    ...mock.client,
    async createCheckRun(params) {
      createCalls++;
      if (createCalls === 1) {
        assert.equal(params.forceRefreshAuth, false);
        throw Object.assign(new Error('Bad credentials'), { status: 401 });
      }
      assert.equal(params.forceRefreshAuth, true);
      return mock.client.createCheckRun(params);
    },
  };
  const pubReauth = new CheckRunPublisher({
    checksClient: reauthClient,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: () => {} },
  });
  const resReauth = await pubReauth.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-401',
    isFork: false,
  });
  assert.equal(resReauth.status, 'created');
  assert.equal(registry.size(), 1);

  await pubReauth.completeOpenRunsOnShutdown('SIGTERM received');
  assert.equal(registry.size(), 0);
  const last = mock.updateCalls[mock.updateCalls.length - 1];
  assert.equal(last.status, 'completed');
  assert.equal(last.conclusion, 'failure');
});

test('CheckRunPublisher avoids duplicate completion when completeCheckRun and completeOpenRunsOnShutdown race', async () => {
  const registry = new OpenCheckRunRegistry();
  const mock = createMockChecksClient();
  let releaseFinalUpdate!: () => void;
  let finalUpdateGate = new Promise<void>((resolve) => {
    releaseFinalUpdate = resolve;
  });

  const racingClient: GitHubChecksClient = {
    ...mock.client,
    async updateCheckRun(params) {
      if (params.status === 'completed') {
        await finalUpdateGate;
      }
      return mock.client.updateCheckRun(params);
    },
  };

  const publisher = new CheckRunPublisher({
    checksClient: racingClient,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: () => {} },
  });

  const start = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 1,
    headSha: 'abc123456789',
    deliveryId: 'd-race-1',
    isFork: false,
  });
  if (start.status !== 'created') throw new Error('Expected created');

  const result = makeResult(0);
  const ctx = { headSha: 'abc123456789', model: 'm', durationMs: 500 };

  // Normal completion wins claim and enters in-flight completed update; shutdown must not double-complete
  const completionPromise = publisher.completeCheckRun({
    checkRunId: start.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-race-1',
    output: buildCheckOutput(result, ctx),
    reviewResult: result,
    outputContext: ctx,
  });
  await publisher.completeOpenRunsOnShutdown('Server shutting down');
  releaseFinalUpdate();

  const outcome = await completionPromise;
  assert.equal(outcome.status, 'published');
  assert.equal(mock.updateCalls.filter((u) => u.status === 'completed').length, 1);

  // Reverse race: shutdown claims open run first, concurrent completeCheckRun returns interrupted without updating
  const registry2 = new OpenCheckRunRegistry();
  const mock2 = createMockChecksClient();
  let releaseSecondUpdate!: () => void;
  const secondUpdateGate = new Promise<void>((resolve) => {
    releaseSecondUpdate = resolve;
  });

  const racingClient2: GitHubChecksClient = {
    ...mock2.client,
    async updateCheckRun(params) {
      if (params.status === 'completed') {
        await secondUpdateGate;
      }
      return mock2.client.updateCheckRun(params);
    },
  };

  const publisher2 = new CheckRunPublisher({
    checksClient: racingClient2,
    registry: registry2,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: () => {} },
  });

  const start2 = await publisher2.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 2,
    headSha: 'def123456789',
    deliveryId: 'd-race-2',
    isFork: false,
  });
  if (start2.status !== 'created') throw new Error('Expected created');

  const shutdownPromise = publisher2.completeOpenRunsOnShutdown('Server shutting down');
  const lateCompletion = await publisher2.completeCheckRun({
    checkRunId: start2.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-race-2',
    output: buildCheckOutput(result, ctx),
    reviewResult: result,
    outputContext: ctx,
  });
  releaseSecondUpdate();
  await shutdownPromise;

  assert.equal(lateCompletion.status, 'interrupted');
  const completedForRun2 = mock2.updateCalls.filter(
    (u) => u.checkRunId === start2.checkRunId && u.status === 'completed'
  );
  assert.equal(completedForRun2.length, 1);
  assert.equal(completedForRun2[0].conclusion, 'failure');
});

test('CheckRunPublisher concludes failure when a critical finding exists and passes once resolved', async () => {
  const registry = new OpenCheckRunRegistry();
  const mock = createMockChecksClient();
  const publisher = new CheckRunPublisher({
    checksClient: mock.client,
    registry,
    config: {
      appId: '4737427',
      checkRunName: 'CodeSage Review',
      requestTimeoutMs: 5000,
      publishBudgetMs: 15000,
    },
    logger: { log: () => {}, error: () => {} },
  });

  // 1. Commit SHA 1 has a critical finding -> GitHub Check Run concludes `failure`
  const startFail = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 5,
    headSha: 'sha-crit-1',
    deliveryId: 'd-crit-1',
    isFork: false,
  });
  if (startFail.status !== 'created') throw new Error('Expected created');

  const critResult: ReviewResult = {
    ...makeResult(0),
    headSha: 'sha-crit-1',
    findings: [
      {
        severity: 'critical',
        category: 'security',
        filename: 'src/auth.ts',
        line: 12,
        message: 'Hardcoded JWT secret',
        suggestion: 'Load secret from environment.',
        confidence: 'high',
      },
    ],
  };
  const critCtx = { headSha: 'sha-crit-1', model: 'm', durationMs: 500, maxAnnotations: 200 };
  await publisher.completeCheckRun({
    checkRunId: startFail.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-crit-1',
    output: buildCheckOutput(critResult, critCtx),
    reviewResult: critResult,
    outputContext: critCtx,
  });

  const critCompleted = mock.updateCalls.filter(
    (u) => u.checkRunId === startFail.checkRunId && u.status === 'completed'
  );
  assert.equal(critCompleted.length, 1);
  assert.equal(critCompleted[0].conclusion, 'failure');

  // 2. Follow-up commit resolves critical finding cleanly -> Check Run concludes `success`
  const startClean = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 5,
    headSha: 'sha-clean-2',
    deliveryId: 'd-clean-2',
    isFork: false,
  });
  if (startClean.status !== 'created') throw new Error('Expected created');

  const cleanRes: ReviewResult = { ...makeResult(0), headSha: 'sha-clean-2' };
  const cleanCtx = { headSha: 'sha-clean-2', model: 'm', durationMs: 400, maxAnnotations: 200 };
  await publisher.completeCheckRun({
    checkRunId: startClean.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-clean-2',
    output: buildCheckOutput(cleanRes, cleanCtx),
    reviewResult: cleanRes,
    outputContext: cleanCtx,
  });

  const cleanCompleted = mock.updateCalls.filter(
    (u) => u.checkRunId === startClean.checkRunId && u.status === 'completed'
  );
  assert.equal(cleanCompleted.length, 1);
  assert.equal(cleanCompleted[0].conclusion, 'success');

  // 3. Follow-up commit with only non-critical findings concludes `neutral` (passes required check)
  const startNonCrit = await publisher.prepareAndStartCheckRun({
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    repoId: 10,
    pullNumber: 5,
    headSha: 'sha-med-3',
    deliveryId: 'd-med-3',
    isFork: false,
  });
  if (startNonCrit.status !== 'created') throw new Error('Expected created');

  const medRes: ReviewResult = { ...makeResult(1), headSha: 'sha-med-3' };
  const medCtx = { headSha: 'sha-med-3', model: 'm', durationMs: 400, maxAnnotations: 200 };
  await publisher.completeCheckRun({
    checkRunId: startNonCrit.checkRunId,
    installationId: 1,
    owner: 'harshs45',
    repo: 'CodeSage-Test',
    deliveryId: 'd-med-3',
    output: buildCheckOutput(medRes, medCtx),
    reviewResult: medRes,
    outputContext: medCtx,
  });

  const medCompleted = mock.updateCalls.filter(
    (u) => u.checkRunId === startNonCrit.checkRunId && u.status === 'completed'
  );
  assert.equal(medCompleted.length, 1);
  assert.equal(medCompleted[0].conclusion, 'neutral');
});
