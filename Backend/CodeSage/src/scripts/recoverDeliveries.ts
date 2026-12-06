import 'dotenv/config';
import { App } from '@octokit/app';
import { Octokit } from '@octokit/rest';
import { DEFAULT_RECOVERY_LOOKBACK_HOURS, DEFAULT_RECOVERY_MAX_DELIVERIES } from '../config';
import { sanitizeSingleLine } from '../sanitizer';

export interface AppWebhookDeliverySummary {
  id: number;
  guid: string;
  delivered_at: string;
  redelivery: boolean;
  status_code: number | null;
  status: string;
  event: string;
  action: string | null;
}

export interface GitHubWebhookDeliveriesClient {
  listDeliveries(params: { cursor?: string; perPage: number }): Promise<{
    deliveries: AppWebhookDeliverySummary[];
    nextCursor?: string;
  }>;
  redeliverDelivery(deliveryId: number): Promise<void>;
}

export interface RecoverDeliveriesOptions {
  dryRun: boolean;
  limit: number;
  lookbackHours: number;
  client: GitHubWebhookDeliveriesClient;
  nowFn?: () => number;
  logger?: { log: (m: string) => void; error: (m: string) => void };
}

export interface RecoverDeliveriesResult {
  inspectedCount: number;
  eligibleFailedCount: number;
  attemptedCount: number;
  succeededRedeliveries: number[];
  failedRedeliveries: number[];
  dryRunCandidates: number[];
}

const HANDLED_EVENTS = new Set<string>(['pull_request']);

export function createDefaultWebhookDeliveriesClient(params: {
  appId: string;
  privateKey: string;
}): GitHubWebhookDeliveriesClient {
  const normalizedKey = params.privateKey.replace(/\\n/g, '\n');
  const app = new App({
    appId: params.appId,
    privateKey: normalizedKey,
    Octokit,
  });

  return {
    async listDeliveries({ cursor, perPage }) {
      const resp = await app.octokit.request('GET /app/hook/deliveries', {
        per_page: perPage,
        ...(cursor ? { cursor } : {}),
      });
      const linkHeader = typeof resp.headers.link === 'string' ? resp.headers.link : '';
      const nextMatch = /<[^>]*[?&]cursor=([^&>]+)[^>]*>;\s*rel="next"/i.exec(linkHeader);
      const nextCursor = nextMatch ? decodeURIComponent(nextMatch[1]) : undefined;
      const items = Array.isArray(resp.data) ? resp.data : [];
      return {
        deliveries: items.map((d) => ({
          id: Number(d.id),
          guid: String(d.guid ?? ''),
          delivered_at: String(d.delivered_at ?? ''),
          redelivery: Boolean(d.redelivery),
          status_code: typeof d.status_code === 'number' ? d.status_code : null,
          status: String(d.status ?? ''),
          event: String(d.event ?? ''),
          action: typeof d.action === 'string' ? d.action : null,
        })),
        nextCursor,
      };
    },

    async redeliverDelivery(deliveryId: number) {
      await app.octokit.request('POST /app/hook/deliveries/{delivery_id}/attempts', {
        delivery_id: deliveryId,
      });
    },
  };
}

function isFailedHttpStatus(statusCode: number | null): boolean {
  return statusCode === null || statusCode < 200 || statusCode >= 300;
}

/**
 * Finds failed GitHub App webhook deliveries within the 3-day retention window that have
 * not yet been successfully redelivered and requests redelivery cleanly up to `limit`.
 */
export async function runRecoverDeliveries(
  options: RecoverDeliveriesOptions
): Promise<RecoverDeliveriesResult> {
  const logger = options.logger ?? console;
  const nowMs = (options.nowFn ?? Date.now)();
  const cutoffMs = nowMs - Math.max(1, Math.min(72, options.lookbackHours)) * 60 * 60 * 1000;

  const allDeliveries: AppWebhookDeliverySummary[] = [];
  let cursor: string | undefined;
  const maxPages = 10;

  for (let page = 0; page < maxPages; page++) {
    const resp = await options.client.listDeliveries({ cursor, perPage: 100 });
    allDeliveries.push(...resp.deliveries);

    const oldestInBatch = resp.deliveries[resp.deliveries.length - 1];
    const oldestTime = oldestInBatch ? Date.parse(oldestInBatch.delivered_at) : NaN;
    if (!resp.nextCursor || resp.deliveries.length === 0 || (Number.isFinite(oldestTime) && oldestTime < cutoffMs)) {
      break;
    }
    cursor = resp.nextCursor;
  }

  // Record every GUID that eventually achieved a 2xx delivery/redelivery.
  const succeededGuids = new Set<string>();
  for (const d of allDeliveries) {
    if (d.guid && d.status_code !== null && d.status_code >= 200 && d.status_code < 300) {
      succeededGuids.add(d.guid);
    }
  }

  const seenFailedGuids = new Set<string>();
  const candidates: AppWebhookDeliverySummary[] = [];
  for (const d of allDeliveries) {
    const ts = Date.parse(d.delivered_at);
    if (Number.isFinite(ts) && ts < cutoffMs) {
      continue;
    }
    if (!HANDLED_EVENTS.has(d.event)) {
      continue;
    }
    if (!isFailedHttpStatus(d.status_code)) {
      continue;
    }
    if (d.guid && (succeededGuids.has(d.guid) || seenFailedGuids.has(d.guid))) {
      continue;
    }
    if (d.guid) {
      seenFailedGuids.add(d.guid);
    }
    candidates.push(d);
  }

  const selected = candidates.slice(0, Math.max(1, options.limit));
  const succeededRedeliveries: number[] = [];
  const failedRedeliveries: number[] = [];
  const dryRunCandidates: number[] = [];

  for (const candidate of selected) {
    const safeGuid = sanitizeSingleLine(candidate.guid || 'none', 80);
    if (options.dryRun) {
      dryRunCandidates.push(candidate.id);
      logger.log(
        `[DRY-RUN] Would redeliver webhook deliveryId=${candidate.id} guid=${safeGuid} event=${sanitizeSingleLine(candidate.event, 40)} statusCode=${candidate.status_code ?? 'null'}`
      );
      continue;
    }

    try {
      await options.client.redeliverDelivery(candidate.id);
      succeededRedeliveries.push(candidate.id);
      logger.log(
        `Redelivery requested: deliveryId=${candidate.id} guid=${safeGuid} event=${sanitizeSingleLine(candidate.event, 40)}`
      );
    } catch (err) {
      failedRedeliveries.push(candidate.id);
      const safeErr = sanitizeSingleLine(err instanceof Error ? err.message : 'Request error', 180);
      logger.error(
        `Redelivery failed: deliveryId=${candidate.id} guid=${safeGuid} reason="${safeErr}"`
      );
    }
  }

  return {
    inspectedCount: allDeliveries.length,
    eligibleFailedCount: candidates.length,
    attemptedCount: options.dryRun ? 0 : selected.length,
    succeededRedeliveries,
    failedRedeliveries,
    dryRunCandidates,
  };
}

export function parseRecoverCliArgs(argv: string[]): {
  dryRun: boolean;
  limit: number;
  lookbackHours: number;
} {
  let dryRun = false;
  let limit = Number(process.env.RECOVERY_MAX_DELIVERIES ?? DEFAULT_RECOVERY_MAX_DELIVERIES);
  let lookbackHours = Number(process.env.RECOVERY_LOOKBACK_HOURS ?? DEFAULT_RECOVERY_LOOKBACK_HOURS);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--limit' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 200) {
        limit = parsed;
      }
    } else if (arg === '--hours' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 72) {
        lookbackHours = parsed;
      }
    }
  }

  return {
    dryRun,
    limit: Number.isInteger(limit) && limit >= 1 ? Math.min(limit, 200) : DEFAULT_RECOVERY_MAX_DELIVERIES,
    lookbackHours:
      Number.isInteger(lookbackHours) && lookbackHours >= 1
        ? Math.min(lookbackHours, 72)
        : DEFAULT_RECOVERY_LOOKBACK_HOURS,
  };
}

async function main(): Promise<void> {
  const appId = process.env.GITHUB_APP_ID?.trim();
  const privateKey = process.env.GITHUB_PRIVATE_KEY?.trim();
  const missing: string[] = [];
  if (!appId) missing.push('GITHUB_APP_ID');
  if (!privateKey) missing.push('GITHUB_PRIVATE_KEY');
  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exitCode = 1;
    return;
  }

  const cliOpts = parseRecoverCliArgs(process.argv.slice(2));
  const client = createDefaultWebhookDeliveriesClient({ appId: appId!, privateKey: privateKey! });

  const result = await runRecoverDeliveries({
    ...cliOpts,
    client,
  });

  console.log(
    `Recovery summary: inspected=${result.inspectedCount}, eligibleFailed=${result.eligibleFailedCount}, requested=${result.succeededRedeliveries.length}, failed=${result.failedRedeliveries.length}, dryRun=${cliOpts.dryRun}`
  );
  if (result.failedRedeliveries.length > 0) {
    process.exitCode = 1;
  }
}

if (require.main === module) {
  void main();
}
