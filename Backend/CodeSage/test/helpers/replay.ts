import http from 'node:http';
import { AddressInfo } from 'node:net';
import { AppConfig } from '../../src/config';
import { AppDependencies, CodeSageApp, createApp } from '../../src/app';
import { computeGitHubSignature } from '../../src/webhook/verifySignature';

export function createTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0,
    githubWebhookSecret: 'test-only-webhook-secret-123456',
    githubAppId: '4737427',
    githubPrivateKey: '-----BEGIN RSA PRIVATE KEY-----\ntest\n-----END RSA PRIVATE KEY-----',
    groqApiKey: 'test-only-groq-key',
    groqModel: 'test-model',
    groqUseJsonMode: true,
    maxFilesPerReview: 30,
    maxCharsPerPatch: 12000,
    maxTotalCharsPerReview: 60000,
    maxUserPromptCharsPerRequest: 10000,
    maxFilesPerRequest: 6,
    maxRequestsPerReview: 12,
    maxModelOutputTokens: 4096,
    maxConcurrentModelCalls: 2,
    maxReviewTokenBudget: 24000,
    maxReviewCostUsd: 0.25,
    modelInputCostPer1MTokens: 0.15,
    modelOutputCostPer1MTokens: 0.6,
    groqRequestTimeoutMs: 60000,
    reviewDeadlineMs: 180000,
    maxConcurrentReviews: 2,
    maxQueuedReviews: 10,
    deliveryCacheTtlMs: 3600000,
    deliveryCacheMaxSize: 1000,
    shutdownGraceMs: 2000,
    checkRunEnabled: false,
    checkRunName: 'CodeSage Review',
    maxAnnotationsPerRun: 200,
    checkRunRequestTimeoutMs: 15000,
    checkRunPublishBudgetMs: 45000,
    ...overrides,
  };
}

export interface StartedTestServer {
  baseUrl: string;
  codeSageApp: CodeSageApp;
  close: () => Promise<void>;
}

export async function startTestServer(deps: AppDependencies): Promise<StartedTestServer> {
  const codeSageApp = createApp(deps);
  const server = http.createServer(codeSageApp.app);

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    codeSageApp,
    close: async () => {
      await codeSageApp.shutdown();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export interface ReplayRequestOptions {
  baseUrl: string;
  rawBody: Buffer | string;
  secret?: string;
  signatureHeader?: string;
  event?: string;
  deliveryId?: string;
  contentType?: string;
}

export async function sendSignedWebhook(options: ReplayRequestOptions): Promise<{
  status: number;
  body: unknown;
}> {
  const rawBuffer = Buffer.isBuffer(options.rawBody)
    ? options.rawBody
    : Buffer.from(options.rawBody, 'utf8');

  const headers: Record<string, string> = {};
  if (options.contentType !== '') {
    headers['content-type'] = options.contentType ?? 'application/json';
  }
  if (options.event !== undefined) {
    headers['x-github-event'] = options.event;
  }
  if (options.deliveryId !== undefined) {
    headers['x-github-delivery'] = options.deliveryId;
  }
  if (options.signatureHeader !== undefined) {
    headers['x-hub-signature-256'] = options.signatureHeader;
  } else if (options.secret !== undefined) {
    headers['x-hub-signature-256'] = computeGitHubSignature(rawBuffer, options.secret);
  }

  const response = await fetch(`${options.baseUrl}/webhook/github`, {
    method: 'POST',
    headers,
    body: new Uint8Array(rawBuffer),
  });

  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // keep text
  }

  return { status: response.status, body: parsed };
}

export function buildPullRequestPayload(overrides: {
  action?: string;
  installationId?: number;
  owner?: string;
  repo?: string;
  pullNumber?: number;
  headSha?: string;
  draft?: boolean;
  title?: string;
} = {}): Record<string, unknown> {
  return {
    action: overrides.action ?? 'opened',
    installation:
      overrides.installationId === undefined
        ? { id: 999999 }
        : { id: overrides.installationId },
    repository: {
      name: overrides.repo ?? 'CodeSage-Test',
      owner: {
        login: overrides.owner ?? 'harshs45',
      },
    },
    pull_request: {
      number: overrides.pullNumber ?? 1,
      title: overrides.title ?? 'Test PR',
      draft: overrides.draft ?? false,
      head: {
        sha: overrides.headSha ?? 'abc1234567890def',
      },
    },
  };
}
