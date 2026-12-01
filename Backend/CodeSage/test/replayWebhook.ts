import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { computeGitHubSignature } from '../src/webhook/verifySignature';

interface CliOptions {
  url: string;
  owner: string;
  repo: string;
  pr: number;
  installationId: number;
  headSha: string;
  action: string;
  deliveryId: string;
  payloadFile?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        args.set(key, next);
        i++;
      }
    }
  }

  const port = process.env.PORT?.trim() || '3000';
  return {
    url: args.get('url') ?? `http://127.0.0.1:${port}/webhook/github`,
    owner: args.get('owner') ?? 'harshs45',
    repo: args.get('repo') ?? 'CodeSage-Test',
    pr: Number(args.get('pr') ?? '1'),
    installationId: Number(args.get('installation-id') ?? '1'),
    headSha: args.get('sha') ?? 'HEAD',
    action: args.get('action') ?? 'opened',
    deliveryId: args.get('delivery') ?? `replay-${Date.now()}`,
    payloadFile: args.get('payload'),
  };
}

async function main(): Promise<void> {
  const secret = process.env.GITHUB_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error('ERROR: GITHUB_WEBHOOK_SECRET is required in local .env to sign replay payloads.');
    process.exitCode = 1;
    return;
  }

  const opts = parseArgs(process.argv.slice(2));
  let rawBody: Buffer;

  if (opts.payloadFile) {
    const resolved = path.resolve(opts.payloadFile);
    rawBody = fs.readFileSync(resolved);
  } else {
    if (!Number.isInteger(opts.pr) || opts.pr <= 0) {
      console.error('ERROR: --pr must be a positive integer.');
      process.exitCode = 1;
      return;
    }
    if (!Number.isInteger(opts.installationId) || opts.installationId <= 0) {
      console.error('ERROR: --installation-id must be a positive integer.');
      process.exitCode = 1;
      return;
    }

    const payload = {
      action: opts.action,
      installation: { id: opts.installationId },
      repository: {
        name: opts.repo,
        owner: { login: opts.owner },
      },
      pull_request: {
        number: opts.pr,
        title: `Replay PR #${opts.pr}`,
        draft: false,
        head: { sha: opts.headSha },
      },
    };
    rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
  }

  const signature = computeGitHubSignature(rawBody, secret);

  const response = await fetch(opts.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': 'pull_request',
      'x-github-delivery': opts.deliveryId,
      'x-hub-signature-256': signature,
    },
    body: new Uint8Array(rawBody),
  });

  const text = await response.text();
  console.log(`Replay response: HTTP ${response.status} ${text}`);
}

void main();
