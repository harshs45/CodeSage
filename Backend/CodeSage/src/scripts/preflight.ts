import 'dotenv/config';
import { App } from '@octokit/app';
import { Octokit } from '@octokit/rest';
import Groq from 'groq-sdk';
import { loadWorkerConfig, WorkerConfig } from '../config';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  redactRedisUrl,
} from '../redis/connection';
import { sanitizeSingleLine } from '../sanitizer';
import { VerifyRedisClient, verifyRedisInstance } from './verifyRedis';

export type PreflightCheckStatus = 'PASS' | 'FAIL' | 'SKIPPED';

export interface PreflightCheckItem {
  name: string;
  status: PreflightCheckStatus;
  detail: string;
}

export interface PreflightReport {
  overallPass: boolean;
  checks: PreflightCheckItem[];
}

export interface PreflightDependencies {
  env: NodeJS.ProcessEnv;
  nodeVersion?: string;
  checkRedis?: (config: WorkerConfig) => Promise<{
    version: string;
    maxmemoryPolicy: string | null;
    maxmemoryPolicyVerified?: boolean;
  }>;
  checkGitHubAppAuth?: (config: WorkerConfig) => Promise<{ appSlug?: string }>;
  checkGroqReachable?: (config: WorkerConfig) => Promise<{ modelPresent: boolean }>;
  checkRenderHealth?: (url: string) => Promise<{ status: number; bodyStatus?: string }>;
}

function parseMajorNodeVersion(versionStr: string): number {
  const clean = versionStr.replace(/^v/, '');
  const major = Number(clean.split('.')[0]);
  return Number.isFinite(major) ? major : 0;
}

async function defaultCheckRedis(
  config: WorkerConfig
): Promise<{ version: string; maxmemoryPolicy: string | null; maxmemoryPolicyVerified: boolean }> {
  const client = createRedisProducerConnection({
    redisUrl: config.redis.redisUrl,
    enqueueTimeoutMs: Math.max(config.redis.enqueueTimeoutMs, 3000),
    maxConnectAttempts: 1,
    lazyConnect: true,
  });
  try {
    await client.connect();
    const verifyClient: VerifyRedisClient = {
      ping: () => client.ping(),
      info: (section) => client.info(section),
      config: (sub, param) => client.config(sub, param),
    };
    const report = await verifyRedisInstance(
      verifyClient,
      redactRedisUrl(config.redis.redisUrl),
      { log: () => {}, warn: () => {} }
    );
    return {
      version: report.version,
      maxmemoryPolicy: report.maxmemoryPolicy,
      maxmemoryPolicyVerified: report.maxmemoryPolicyVerified,
    };
  } finally {
    await closeRedisConnection(client, 1000);
  }
}

async function defaultCheckGitHubAppAuth(config: WorkerConfig): Promise<{ appSlug?: string }> {
  const app = new App({
    appId: config.githubAppId,
    privateKey: config.githubPrivateKey,
    Octokit,
  });
  const resp = await app.octokit.request('GET /app');
  const data = resp.data as { slug?: string } | null;
  return { appSlug: data?.slug };
}

async function defaultCheckGroqReachable(config: WorkerConfig): Promise<{ modelPresent: boolean }> {
  const groq = new Groq({ apiKey: config.groqApiKey, timeout: 15000, maxRetries: 0 });
  const list = await groq.models.list();
  const ids = list.data.map((m) => m.id);
  return { modelPresent: ids.includes(config.groqModel) };
}

async function defaultCheckRenderHealth(url: string): Promise<{ status: number; bodyStatus?: string }> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
  let bodyStatus: string | undefined;
  try {
    const json = (await resp.json()) as { status?: unknown };
    if (typeof json.status === 'string') {
      bodyStatus = json.status;
    }
  } catch {
    // non-json
  }
  return { status: resp.status, bodyStatus };
}

/**
 * Runs non-destructive worker environment and dependency pre-flight checks without printing secrets.
 */
export async function runWorkerPreflight(deps: PreflightDependencies): Promise<PreflightReport> {
  const checks: PreflightCheckItem[] = [];
  const nodeVer = deps.nodeVersion ?? process.version;
  const nodeMajor = parseMajorNodeVersion(nodeVer);
  if (nodeMajor >= 24) {
    checks.push({ name: 'Node version', status: 'PASS', detail: nodeVer });
  } else {
    checks.push({ name: 'Node version', status: 'FAIL', detail: `${nodeVer} (requires >= v24.0.0)` });
  }

  let workerConfig: WorkerConfig | null = null;
  try {
    workerConfig = loadWorkerConfig(deps.env);
    const limitNote =
      workerConfig.groqTpmLimit !== undefined || workerConfig.groqRpmLimit !== undefined
        ? `TPM=${workerConfig.groqTpmLimit ?? 'unset'}, RPM=${workerConfig.groqRpmLimit ?? 'unset'}`
        : 'GROQ_TPM_LIMIT/GROQ_RPM_LIMIT unset (shared 429 cooldown still active)';
    checks.push({
      name: 'Worker environment',
      status: 'PASS',
      detail: `All required worker variables present (${limitNote})`,
    });
  } catch (err) {
    checks.push({
      name: 'Worker environment',
      status: 'FAIL',
      detail: sanitizeSingleLine(err instanceof Error ? err.message : 'Invalid config', 220),
    });
  }

  if (!workerConfig) {
    checks.push({ name: 'Redis & noeviction', status: 'SKIPPED', detail: 'Skipped due to invalid worker env' });
    checks.push({ name: 'GitHub App auth', status: 'SKIPPED', detail: 'Skipped due to invalid worker env' });
    checks.push({ name: 'Groq API reachability', status: 'SKIPPED', detail: 'Skipped due to invalid worker env' });
  } else {
    try {
      const r = await (deps.checkRedis ?? defaultCheckRedis)(workerConfig);
      const policyVerified = r.maxmemoryPolicyVerified ?? r.maxmemoryPolicy === 'noeviction';
      const policyDetail = policyVerified
        ? `policy=${r.maxmemoryPolicy}`
        : 'policy=unverified (WARNING: confirm noeviction in Redis provider dashboard)';
      checks.push({
        name: 'Redis & noeviction',
        status: 'PASS',
        detail: `${redactRedisUrl(workerConfig.redis.redisUrl)} version=${r.version} ${policyDetail}`,
      });
    } catch (err) {
      checks.push({
        name: 'Redis & noeviction',
        status: 'FAIL',
        detail: sanitizeSingleLine(redactRedisUrl(err instanceof Error ? err.message : String(err)), 220),
      });
    }

    try {
      const g = await (deps.checkGitHubAppAuth ?? defaultCheckGitHubAppAuth)(workerConfig);
      checks.push({
        name: 'GitHub App auth',
        status: 'PASS',
        detail: `Authenticated appId=${workerConfig.githubAppId}${g.appSlug ? ` slug=${sanitizeSingleLine(g.appSlug, 60)}` : ''}`,
      });
    } catch (err) {
      checks.push({
        name: 'GitHub App auth',
        status: 'FAIL',
        detail: sanitizeSingleLine(err instanceof Error ? err.message : String(err), 220),
      });
    }

    try {
      const m = await (deps.checkGroqReachable ?? defaultCheckGroqReachable)(workerConfig);
      if (m.modelPresent) {
        checks.push({
          name: 'Groq API reachability',
          status: 'PASS',
          detail: `Model "${sanitizeSingleLine(workerConfig.groqModel, 80)}" available`,
        });
      } else {
        checks.push({
          name: 'Groq API reachability',
          status: 'FAIL',
          detail: `Groq reachable, but GROQ_MODEL "${sanitizeSingleLine(workerConfig.groqModel, 80)}" not found`,
        });
      }
    } catch (err) {
      checks.push({
        name: 'Groq API reachability',
        status: 'FAIL',
        detail: sanitizeSingleLine(err instanceof Error ? err.message : String(err), 220),
      });
    }
  }

  const renderHealthUrl = deps.env.RENDER_HEALTH_URL?.trim();
  if (!renderHealthUrl) {
    checks.push({
      name: 'Render API /health',
      status: 'SKIPPED',
      detail: 'RENDER_HEALTH_URL not configured',
    });
  } else {
    try {
      const res = await (deps.checkRenderHealth ?? defaultCheckRenderHealth)(renderHealthUrl);
      if (res.status === 200 && res.bodyStatus === 'ok') {
        checks.push({
          name: 'Render API /health',
          status: 'PASS',
          detail: `HTTP 200 status=ok (${sanitizeSingleLine(renderHealthUrl, 120)})`,
        });
      } else {
        checks.push({
          name: 'Render API /health',
          status: 'FAIL',
          detail: `Unexpected response HTTP ${res.status} status=${res.bodyStatus ?? 'unknown'}`,
        });
      }
    } catch (err) {
      checks.push({
        name: 'Render API /health',
        status: 'FAIL',
        detail: sanitizeSingleLine(err instanceof Error ? err.message : String(err), 200),
      });
    }
  }

  return {
    overallPass: checks.every((c) => c.status !== 'FAIL'),
    checks,
  };
}

async function main(): Promise<void> {
  const report = await runWorkerPreflight({ env: process.env });
  for (const check of report.checks) {
    console.log(`[${check.status}] ${check.name}: ${check.detail}`);
  }
  if (!report.overallPass) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}
