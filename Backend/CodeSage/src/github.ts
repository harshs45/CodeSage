import { App } from '@octokit/app';
import { Octokit } from '@octokit/rest';
import {
  CheckAnnotationInput,
  CheckRunConclusion,
  ReviewErrorCode,
  ReviewFile,
} from './types';
import { sanitizeSingleLine } from './sanitizer';

export const GITHUB_MAX_CHANGED_FILES_CAP = 3000;

export interface FetchPullRequestParams {
  installationId: number;
  owner: string;
  repo: string;
  repositoryId?: number;
  pullNumber: number;
  expectedHeadSha: string;
  signal?: AbortSignal;
}

export interface ResolvedRepositoryInfo {
  id: number;
  owner: string;
  name: string;
}

export interface PullRequestHeadState {
  headSha: string;
  state: 'open' | 'closed';
  merged: boolean;
}

export type GitHubFetchResult =
  | {
      status: 'ok';
      headSha: string;
      repoId?: number;
      resolvedOwner?: string;
      resolvedRepo?: string;
      headRepoIsNull?: boolean;
      title: string;
      files: ReviewFile[];
      hitFileListingCap: boolean;
    }
  | {
      status: 'closed_pr';
      state: 'closed';
      merged: boolean;
      headSha: string;
      resolvedOwner?: string;
      resolvedRepo?: string;
    }
  | {
      status: 'superseded';
      latestHeadSha: string;
      resolvedOwner?: string;
      resolvedRepo?: string;
    }
  | {
      status: 'aborted';
    }
  | {
      status: 'failed';
      errorCode: ReviewErrorCode;
      safeMessage: string;
      httpStatus?: number;
      retryAfterMs?: number;
    };

export interface GitHubPullRequestClient {
  fetchPullRequestData(params: FetchPullRequestParams): Promise<GitHubFetchResult>;
  resolveRepositoryById?(params: {
    installationId: number;
    repositoryId: number;
    signal?: AbortSignal;
  }): Promise<ResolvedRepositoryInfo>;
  getPullRequestHead?(params: {
    installationId: number;
    owner: string;
    repo: string;
    pullNumber: number;
    signal?: AbortSignal;
  }): Promise<PullRequestHeadState>;
}

export interface RemoteCheckRun {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  appId: number | null;
  title: string | null;
  annotationCount: number;
}

export interface RemoteAnnotation {
  path: string | null;
  start_line: number | null;
  end_line: number | null;
  annotation_level: string | null;
  title: string | null;
  message: string | null;
}

export interface ChecksRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  forceRefreshAuth?: boolean;
}

export interface GitHubChecksClient {
  listCheckRunsForRef(
    params: {
      installationId: number;
      owner: string;
      repo: string;
      ref: string;
    } & ChecksRequestOptions
  ): Promise<RemoteCheckRun[]>;

  createCheckRun(
    params: {
      installationId: number;
      owner: string;
      repo: string;
      name: string;
      headSha: string;
      externalId: string;
      status: 'in_progress' | 'completed';
      conclusion?: CheckRunConclusion;
      completedAt?: string;
      output?: {
        title: string;
        summary: string;
        text?: string;
      };
    } & ChecksRequestOptions
  ): Promise<{ id: number }>;

  updateCheckRun(
    params: {
      installationId: number;
      owner: string;
      repo: string;
      checkRunId: number;
      status: 'in_progress' | 'completed';
      conclusion?: CheckRunConclusion;
      completedAt?: string;
      output: {
        title: string;
        summary: string;
        text?: string;
        annotations?: CheckAnnotationInput[];
      };
    } & ChecksRequestOptions
  ): Promise<void>;

  listCheckRunAnnotations(
    params: {
      installationId: number;
      owner: string;
      repo: string;
      checkRunId: number;
    } & ChecksRequestOptions
  ): Promise<RemoteAnnotation[]>;

  getCheckRun?(
    params: {
      installationId: number;
      owner: string;
      repo: string;
      checkRunId: number;
    } & ChecksRequestOptions
  ): Promise<RemoteCheckRun & { headSha?: string }>;
}

interface HttpErrorLike {
  status?: number;
  name?: string;
  code?: string;
  message?: string;
  response?: {
    headers?: Record<string, string | number | undefined>;
  };
}

function isHttpErrorLike(err: unknown): err is HttpErrorLike {
  return typeof err === 'object' && err !== null && ('status' in err || 'message' in err);
}

function isAbortError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as HttpErrorLike;
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

function parseGitHubRetryAfterHeaderMs(
  headers: Record<string, string | number | undefined> | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!headers) {
    return undefined;
  }
  const normalized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      normalized[k.toLowerCase()] = String(v);
    }
  }

  const retryAfterRaw = normalized['retry-after']?.trim();
  if (retryAfterRaw) {
    const secs = Number(retryAfterRaw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.ceil(secs * 1000);
    }
    const dateMs = Date.parse(retryAfterRaw);
    if (Number.isFinite(dateMs)) {
      return Math.max(0, dateMs - nowMs);
    }
  }

  const remaining = normalized['x-ratelimit-remaining'];
  const resetRaw = normalized['x-ratelimit-reset']?.trim();
  if (remaining === '0' && resetRaw) {
    const epochSec = Number(resetRaw);
    if (Number.isFinite(epochSec) && epochSec > 0) {
      return Math.max(0, epochSec * 1000 - nowMs);
    }
  }

  return undefined;
}

export function classifyGitHubError(err: unknown): {
  errorCode: ReviewErrorCode;
  safeMessage: string;
  httpStatus?: number;
  retryAfterMs?: number;
} {
  if (isAbortError(err)) {
    return {
      errorCode: 'TIMEOUT',
      safeMessage: 'GitHub API request was aborted or timed out.',
    };
  }

  if (!isHttpErrorLike(err)) {
    return {
      errorCode: 'GITHUB_API_ERROR',
      safeMessage: 'Unexpected error while communicating with GitHub API.',
    };
  }

  const status = typeof err.status === 'number' ? err.status : undefined;
  const rawMessage = typeof err.message === 'string' ? sanitizeSingleLine(err.message, 200) : '';
  const headers = err.response?.headers;
  const rateLimitRemaining = headers?.['x-ratelimit-remaining'];
  const retryAfterMs = parseGitHubRetryAfterHeaderMs(headers);

  if (status === 401) {
    return {
      errorCode: 'GITHUB_UNAUTHORIZED',
      safeMessage: 'GitHub App authentication failed or installation token was rejected (401).',
      httpStatus: status,
    };
  }

  if (
    status === 429 ||
    (status === 403 &&
      (String(rateLimitRemaining) === '0' || /rate limit|secondary rate/i.test(rawMessage)))
  ) {
    return {
      errorCode: 'GITHUB_RATE_LIMIT',
      safeMessage: `GitHub API rate limit exceeded (${status}).`,
      httpStatus: status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  if (status === 403) {
    return {
      errorCode: 'GITHUB_FORBIDDEN',
      safeMessage: 'Permission denied or repository is not accessible to this installation (403).',
      httpStatus: status,
    };
  }

  if (status === 404) {
    return {
      errorCode: 'GITHUB_NOT_FOUND',
      safeMessage: 'Installation, repository, or pull request was not found or is inaccessible (404).',
      httpStatus: status,
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      errorCode: 'GITHUB_API_ERROR',
      safeMessage: `GitHub API server error (${status}).`,
      httpStatus: status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  return {
    errorCode: 'GITHUB_API_ERROR',
    safeMessage: rawMessage
      ? `GitHub API request failed: ${rawMessage}`
      : 'GitHub API request failed.',
    ...(status !== undefined ? { httpStatus: status } : {}),
  };
}

function buildRequestSignal(
  externalSignal?: AbortSignal,
  timeoutMs?: number
): { signal?: AbortSignal; cleanup: () => void } {
  if (!timeoutMs && !externalSignal) {
    return { signal: undefined, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export function createGitHubClients(options: {
  appId: string;
  privateKey: string;
}): {
  prClient: GitHubPullRequestClient;
  checksClient: GitHubChecksClient;
} {
  const normalizedKey = options.privateKey.replace(/\\n/g, '\n');
  const githubApp = new App({
    appId: options.appId,
    privateKey: normalizedKey,
    Octokit,
  });

  async function getOctokit(installationId: number, forceRefreshAuth?: boolean) {
    const octokit = await githubApp.getInstallationOctokit(installationId);
    if (forceRefreshAuth) {
      await octokit.auth({ type: 'installation', refresh: true });
    }
    return octokit;
  }

  async function resolveRepoViaId(
    octokit: Awaited<ReturnType<typeof githubApp.getInstallationOctokit>>,
    repositoryId: number,
    signal?: AbortSignal
  ): Promise<ResolvedRepositoryInfo> {
    const resp = await octokit.request('GET /repositories/{repository_id}', {
      repository_id: repositoryId,
      request: signal ? { signal } : undefined,
    });
    const repoData = resp.data as { id: number; name: string; owner?: { login?: string } | null };
    const resolvedOwner = repoData.owner?.login;
    if (!resolvedOwner || !repoData.name) {
      throw new Error('GitHub repository metadata missing owner/name for numeric repositoryId.');
    }
    return {
      id: repoData.id,
      owner: resolvedOwner,
      name: repoData.name,
    };
  }

  const prClient: GitHubPullRequestClient = {
    async resolveRepositoryById(params) {
      const octokit = await getOctokit(params.installationId);
      return resolveRepoViaId(octokit, params.repositoryId, params.signal);
    },

    async getPullRequestHead(params) {
      const octokit = await getOctokit(params.installationId);
      const { data: pr } = await octokit.rest.pulls.get({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.pullNumber,
        request: params.signal ? { signal: params.signal } : undefined,
      });
      return {
        headSha: pr.head.sha,
        state: pr.state === 'closed' ? 'closed' : 'open',
        merged: Boolean(pr.merged),
      };
    },

    async fetchPullRequestData(params: FetchPullRequestParams): Promise<GitHubFetchResult> {
      try {
        if (params.signal?.aborted) {
          return { status: 'aborted' };
        }

        const octokit = await getOctokit(params.installationId);
        const request = params.signal ? { signal: params.signal } : undefined;

        let owner = params.owner;
        let repo = params.repo;
        let resolvedRepoId: number | undefined;
        if (params.repositoryId !== undefined) {
          const resolved = await resolveRepoViaId(octokit, params.repositoryId, params.signal);
          owner = resolved.owner;
          repo = resolved.name;
          resolvedRepoId = resolved.id;
        } else {
          // Confirm repository is accessible to this installation before fetching PR data.
          const repoResp = await octokit.rest.repos.get({
            owner,
            repo,
            request,
          });
          resolvedRepoId = repoResp.data.id;
        }

        if (params.signal?.aborted) {
          return { status: 'aborted' };
        }

        const { data: prBefore } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: params.pullNumber,
          request,
        });

        if (prBefore.state === 'closed' || prBefore.merged) {
          return {
            status: 'closed_pr',
            state: 'closed',
            merged: Boolean(prBefore.merged),
            headSha: prBefore.head.sha,
            resolvedOwner: owner,
            resolvedRepo: repo,
          };
        }

        if (prBefore.head.sha !== params.expectedHeadSha) {
          return {
            status: 'superseded',
            latestHeadSha: prBefore.head.sha,
            resolvedOwner: owner,
            resolvedRepo: repo,
          };
        }

        const changedFiles = await octokit.paginate(octokit.rest.pulls.listFiles, {
          owner,
          repo,
          pull_number: params.pullNumber,
          per_page: 100,
          request,
        });

        if (params.signal?.aborted) {
          return { status: 'aborted' };
        }

        // Re-check head SHA and state after paginated fetch to guarantee the diff matches expectedHeadSha.
        const { data: prAfter } = await octokit.rest.pulls.get({
          owner,
          repo,
          pull_number: params.pullNumber,
          request,
        });

        if (prAfter.state === 'closed' || prAfter.merged) {
          return {
            status: 'closed_pr',
            state: 'closed',
            merged: Boolean(prAfter.merged),
            headSha: prAfter.head.sha,
            resolvedOwner: owner,
            resolvedRepo: repo,
          };
        }

        if (prAfter.head.sha !== params.expectedHeadSha) {
          return {
            status: 'superseded',
            latestHeadSha: prAfter.head.sha,
            resolvedOwner: owner,
            resolvedRepo: repo,
          };
        }

        const files: ReviewFile[] = changedFiles.map((file) => ({
          filename: file.filename,
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
          changes: file.changes,
          patch: file.patch,
          previous_filename: file.previous_filename,
        }));

        return {
          status: 'ok',
          headSha: prAfter.head.sha,
          repoId: prAfter.base.repo.id ?? resolvedRepoId,
          resolvedOwner: owner,
          resolvedRepo: repo,
          headRepoIsNull: prAfter.head.repo === null,
          title: prAfter.title,
          files,
          hitFileListingCap: changedFiles.length >= GITHUB_MAX_CHANGED_FILES_CAP,
        };
      } catch (err) {
        if (params.signal?.aborted || isAbortError(err)) {
          return { status: 'aborted' };
        }
        const classified = classifyGitHubError(err);
        return {
          status: 'failed',
          errorCode: classified.errorCode,
          safeMessage: classified.safeMessage,
          ...(classified.httpStatus !== undefined ? { httpStatus: classified.httpStatus } : {}),
          ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
        };
      }
    },
  };

  const checksClient: GitHubChecksClient = {
    async listCheckRunsForRef(params) {
      const octokit = await getOctokit(params.installationId, params.forceRefreshAuth);
      const { signal, cleanup } = buildRequestSignal(params.signal, params.timeoutMs);
      try {
        const runs = await octokit.paginate(octokit.rest.checks.listForRef, {
          owner: params.owner,
          repo: params.repo,
          ref: params.ref,
          per_page: 100,
          request: signal ? { signal } : undefined,
        });
        return runs.map((run) => ({
          id: run.id,
          name: run.name,
          status: run.status,
          conclusion: run.conclusion,
          appId: run.app?.id ?? null,
          title: run.output?.title ?? null,
          annotationCount: run.output?.annotations_count ?? 0,
        }));
      } finally {
        cleanup();
      }
    },

    async createCheckRun(params) {
      const octokit = await getOctokit(params.installationId, params.forceRefreshAuth);
      const { signal, cleanup } = buildRequestSignal(params.signal, params.timeoutMs);
      try {
        const { data } = await octokit.rest.checks.create({
          owner: params.owner,
          repo: params.repo,
          name: params.name,
          head_sha: params.headSha,
          external_id: params.externalId,
          status: params.status,
          conclusion: params.conclusion,
          completed_at: params.completedAt,
          output: params.output,
          request: signal ? { signal } : undefined,
        });
        return { id: data.id };
      } finally {
        cleanup();
      }
    },

    async updateCheckRun(params) {
      const octokit = await getOctokit(params.installationId, params.forceRefreshAuth);
      const { signal, cleanup } = buildRequestSignal(params.signal, params.timeoutMs);
      try {
        await octokit.rest.checks.update({
          owner: params.owner,
          repo: params.repo,
          check_run_id: params.checkRunId,
          status: params.status,
          conclusion: params.conclusion,
          completed_at: params.completedAt,
          output: params.output,
          request: signal ? { signal } : undefined,
        });
      } finally {
        cleanup();
      }
    },

    async listCheckRunAnnotations(params) {
      const octokit = await getOctokit(params.installationId, params.forceRefreshAuth);
      const { signal, cleanup } = buildRequestSignal(params.signal, params.timeoutMs);
      try {
        const annotations = await octokit.paginate(octokit.rest.checks.listAnnotations, {
          owner: params.owner,
          repo: params.repo,
          check_run_id: params.checkRunId,
          per_page: 100,
          request: signal ? { signal } : undefined,
        });
        return annotations.map((a) => ({
          path: a.path,
          start_line: a.start_line,
          end_line: a.end_line,
          annotation_level: a.annotation_level,
          title: a.title,
          message: a.message,
        }));
      } finally {
        cleanup();
      }
    },

    async getCheckRun(params) {
      const octokit = await getOctokit(params.installationId, params.forceRefreshAuth);
      const { signal, cleanup } = buildRequestSignal(params.signal, params.timeoutMs);
      try {
        const { data } = await octokit.rest.checks.get({
          owner: params.owner,
          repo: params.repo,
          check_run_id: params.checkRunId,
          request: signal ? { signal } : undefined,
        });
        return {
          id: data.id,
          name: data.name,
          status: data.status,
          conclusion: data.conclusion,
          appId: data.app?.id ?? null,
          title: data.output?.title ?? null,
          annotationCount: data.output?.annotations_count ?? 0,
          headSha: data.head_sha,
        };
      } finally {
        cleanup();
      }
    },
  };

  return { prClient, checksClient };
}

export function createGitHubPullRequestClient(options: {
  appId: string;
  privateKey: string;
}): GitHubPullRequestClient {
  return createGitHubClients(options).prClient;
}
