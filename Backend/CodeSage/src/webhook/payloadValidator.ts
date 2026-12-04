export type SupportedPullRequestAction =
  | 'opened'
  | 'synchronize'
  | 'reopened'
  | 'ready_for_review';

const SUPPORTED_ACTIONS = new Set<string>([
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
]);

export interface ParsedPullRequestWebhook {
  deliveryId: string;
  event: 'pull_request';
  action: SupportedPullRequestAction;
  installationId: number;
  owner: string;
  repo: string;
  repoId: number | string;
  pullNumber: number;
  headSha: string;
  title: string;
  isFork: boolean;
  headRepoIsNull: boolean;
}

export type WebhookValidationOutcome =
  | { kind: 'accepted'; data: ParsedPullRequestWebhook }
  | {
      kind: 'ignored';
      deliveryId: string;
      event: string;
      reason: string;
      isOwnCheckEvent?: boolean;
    }
  | { kind: 'invalid'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function getPositiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return null;
  }
  return value;
}

function isOwnCheckPayload(
  event: 'check_run' | 'check_suite',
  payload: Record<string, unknown>,
  configuredAppId?: string
): boolean {
  if (!configuredAppId) {
    return false;
  }
  const checkEntity = isRecord(payload[event]) ? payload[event] : null;
  const appObj = checkEntity && isRecord(checkEntity.app) ? checkEntity.app : null;
  const payloadAppId = appObj ? getPositiveInteger(appObj.id) : null;
  return payloadAppId !== null && String(payloadAppId) === String(configuredAppId.trim());
}

export function validateWebhookRequest(
  eventHeader: string | string[] | undefined,
  deliveryHeader: string | string[] | undefined,
  payload: unknown,
  configuredAppId?: string
): WebhookValidationOutcome {
  const event = typeof eventHeader === 'string' ? eventHeader.trim() : '';
  const deliveryId = typeof deliveryHeader === 'string' ? deliveryHeader.trim() : '';

  if (!event) {
    return { kind: 'invalid', reason: 'Missing or invalid x-github-event header.' };
  }
  if (!deliveryId) {
    return { kind: 'invalid', reason: 'Missing or invalid x-github-delivery header.' };
  }
  if (!isRecord(payload)) {
    return { kind: 'invalid', reason: 'Webhook payload must be a JSON object.' };
  }

  if (event === 'check_run' || event === 'check_suite') {
    if (isOwnCheckPayload(event, payload, configuredAppId)) {
      return {
        kind: 'ignored',
        deliveryId,
        event,
        reason: 'IGNORED own check event',
        isOwnCheckEvent: true,
      };
    }
    return {
      kind: 'ignored',
      deliveryId,
      event,
      reason: `Unsupported event "${event}"`,
    };
  }

  if (event !== 'pull_request') {
    return {
      kind: 'ignored',
      deliveryId,
      event,
      reason: `Unsupported event "${event}"`,
    };
  }

  const action = getNonEmptyString(payload.action);
  if (!action) {
    return { kind: 'invalid', reason: 'Missing pull_request action field.' };
  }
  if (!SUPPORTED_ACTIONS.has(action)) {
    return {
      kind: 'ignored',
      deliveryId,
      event,
      reason: `Unsupported pull_request action "${action}"`,
    };
  }

  const installation = isRecord(payload.installation) ? payload.installation : null;
  const installationId = installation ? getPositiveInteger(installation.id) : null;
  if (installationId === null) {
    return {
      kind: 'ignored',
      deliveryId,
      event,
      reason: 'Missing or invalid payload.installation.id',
    };
  }

  const pullRequest = isRecord(payload.pull_request) ? payload.pull_request : null;
  const repository = isRecord(payload.repository) ? payload.repository : null;
  const repoOwner = repository && isRecord(repository.owner) ? repository.owner : null;
  const prHead = pullRequest && isRecord(pullRequest.head) ? pullRequest.head : null;

  if (!pullRequest || !repository || !repoOwner || !prHead) {
    return {
      kind: 'invalid',
      reason: 'Missing required pull_request, repository, or head fields.',
    };
  }

  if (pullRequest.draft === true) {
    return {
      kind: 'ignored',
      deliveryId,
      event,
      reason: 'Draft pull request skipped',
    };
  }

  const owner = getNonEmptyString(repoOwner.login);
  const repo = getNonEmptyString(repository.name);
  const pullNumber = getPositiveInteger(pullRequest.number);
  const headSha = getNonEmptyString(prHead.sha);
  const title = typeof pullRequest.title === 'string' ? pullRequest.title : '';

  if (!owner || !repo || pullNumber === null || !headSha) {
    return {
      kind: 'invalid',
      reason: 'Invalid owner, repo, pull_request.number, or pull_request.head.sha.',
    };
  }

  if (/[/\\\s]/.test(owner) || /[/\\\s]/.test(repo) || /\s/.test(headSha)) {
    return {
      kind: 'invalid',
      reason: 'Malformed characters in owner, repo, or head.sha.',
    };
  }

  const repoId = getPositiveInteger(repository.id) ?? `${owner}/${repo}`;

  // Determine fork status safely, including when head.repo is null (deleted fork).
  let headRepoIsNull = false;
  let isFork = false;
  if ('repo' in prHead) {
    if (prHead.repo === null) {
      headRepoIsNull = true;
      isFork = true;
    } else if (isRecord(prHead.repo)) {
      const headOwner = isRecord(prHead.repo.owner)
        ? getNonEmptyString(prHead.repo.owner.login)
        : null;
      const headRepoName = getNonEmptyString(prHead.repo.name);
      const headRepoId = getPositiveInteger(prHead.repo.id);
      if (
        (headRepoId !== null && typeof repoId === 'number' && headRepoId !== repoId) ||
        (headOwner !== null && headOwner !== owner) ||
        (headRepoName !== null && headRepoName !== repo)
      ) {
        isFork = true;
      }
    }
  }

  return {
    kind: 'accepted',
    data: {
      deliveryId,
      event: 'pull_request',
      action: action as SupportedPullRequestAction,
      installationId,
      owner,
      repo,
      repoId,
      pullNumber,
      headSha,
      title,
      isFork,
      headRepoIsNull,
    },
  };
}
