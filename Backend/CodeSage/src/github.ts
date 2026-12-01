import { App } from '@octokit/app';
import { Octokit } from '@octokit/rest';
import { ReviewErrorCode, ReviewFile } from './types';
import { sanitizeSingleLine } from './sanitizer';

export const GITHUB_MAX_CHANGED_FILES_CAP = 3000;

export interface FetchPullRequestParams {
  installationId: number;
  owner: string;
  repo: string;
  pullNumber: number;
  expectedHeadSha: string;
}

export type GitHubFetchResult =
  | {
      status: 'ok';
      headSha: string;
      title: string;
      files: ReviewFile[];
      hitFileListingCap: boolean;
    }
  | {
      status: 'superseded';
      latestHeadSha: string;
    }
  | {
      status: 'failed';
      errorCode: ReviewErrorCode;
      safeMessage: string;
    };

export interface GitHubPullRequestClient {
  fetchPullRequestData(params: FetchPullRequestParams): Promise<GitHubFetchResult>;
}

interface HttpErrorLike {
  status?: number;
  message?: string;
  response?: {
    headers?: Record<string, string | number | undefined>;
  };
}

function isHttpErrorLike(err: unknown): err is HttpErrorLike {
  return typeof err === 'object' && err !== null && ('status' in err || 'message' in err);
}

export function classifyGitHubError(err: unknown): {
  errorCode: ReviewErrorCode;
  safeMessage: string;
} {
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

  if (status === 401) {
    return {
      errorCode: 'GITHUB_UNAUTHORIZED',
      safeMessage: 'GitHub App authentication failed or installation token was rejected (401).',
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
    };
  }

  if (status === 403) {
    return {
      errorCode: 'GITHUB_FORBIDDEN',
      safeMessage: 'Permission denied or repository is not accessible to this installation (403).',
    };
  }

  if (status === 404) {
    return {
      errorCode: 'GITHUB_NOT_FOUND',
      safeMessage: 'Installation, repository, or pull request was not found or is inaccessible (404).',
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      errorCode: 'GITHUB_API_ERROR',
      safeMessage: `GitHub API server error (${status}).`,
    };
  }

  return {
    errorCode: 'GITHUB_API_ERROR',
    safeMessage: rawMessage
      ? `GitHub API request failed: ${rawMessage}`
      : 'GitHub API request failed.',
  };
}

export function createGitHubPullRequestClient(options: {
  appId: string;
  privateKey: string;
}): GitHubPullRequestClient {
  const normalizedKey = options.privateKey.replace(/\\n/g, '\n');
  const githubApp = new App({
    appId: options.appId,
    privateKey: normalizedKey,
    Octokit,
  });

  return {
    async fetchPullRequestData(params: FetchPullRequestParams): Promise<GitHubFetchResult> {
      try {
        const octokit = await githubApp.getInstallationOctokit(params.installationId);

        // Confirm repository is accessible to this installation before fetching PR data.
        await octokit.rest.repos.get({
          owner: params.owner,
          repo: params.repo,
        });

        const { data: prBefore } = await octokit.rest.pulls.get({
          owner: params.owner,
          repo: params.repo,
          pull_number: params.pullNumber,
        });

        if (prBefore.head.sha !== params.expectedHeadSha) {
          return {
            status: 'superseded',
            latestHeadSha: prBefore.head.sha,
          };
        }

        const changedFiles = await octokit.paginate(octokit.rest.pulls.listFiles, {
          owner: params.owner,
          repo: params.repo,
          pull_number: params.pullNumber,
          per_page: 100,
        });

        // Re-check head SHA after paginated fetch to guarantee the diff matches expectedHeadSha.
        const { data: prAfter } = await octokit.rest.pulls.get({
          owner: params.owner,
          repo: params.repo,
          pull_number: params.pullNumber,
        });

        if (prAfter.head.sha !== params.expectedHeadSha) {
          return {
            status: 'superseded',
            latestHeadSha: prAfter.head.sha,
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
          title: prAfter.title,
          files,
          hitFileListingCap: changedFiles.length >= GITHUB_MAX_CHANGED_FILES_CAP,
        };
      } catch (err) {
        const classified = classifyGitHubError(err);
        return {
          status: 'failed',
          errorCode: classified.errorCode,
          safeMessage: classified.safeMessage,
        };
      }
    },
  };
}
