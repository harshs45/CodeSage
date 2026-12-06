import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULT_LOCAL_REDIS_URL, loadRedisQueueConfig } from '../src/config';
import { createReviewQueue } from '../src/queue/reviewQueue';
import {
  closeRedisConnection,
  createRedisProducerConnection,
  createRedisWorkerConnection,
  PRODUCER_CONNECT_TIMEOUT_MS,
  PRODUCER_RECONNECT_MAX_DELAY_MS,
} from '../src/redis/connection';
import { clearWorkerHeartbeat, writeWorkerHeartbeat } from '../src/redis/heartbeat';
import {
  buildPullRequestPayload,
  createTestConfig,
  sendSignedWebhook,
  startTestServer,
} from './helpers/replay';

function getTestRedisUrl(): string {
  const fromEnv = process.env.TEST_REDIS_URL?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : DEFAULT_LOCAL_REDIS_URL;
}

async function probeTestRedis(redisUrl: string): Promise<boolean> {
  const client = createRedisProducerConnection({
    redisUrl,
    enqueueTimeoutMs: 800,
    maxConnectAttempts: 1,
    lazyConnect: true,
  });
  try {
    await client.connect();
    const pong = await client.ping();
    return pong.trim().toUpperCase() === 'PONG';
  } catch {
    return false;
  } finally {
    await closeRedisConnection(client, 500);
  }
}

async function getUnusedLocalPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function cleanupNamespace(redisUrl: string, queuePrefix: string): Promise<void> {
  const client = createRedisProducerConnection({ redisUrl, enqueueTimeoutMs: 1500, lazyConnect: true });
  try {
    await client.connect();
    const keys = await client.keys(`${queuePrefix}:*`);
    if (keys.length > 0) {
      await client.del(...keys);
    }
  } finally {
    await closeRedisConnection(client, 500);
  }
}

const READY_RECOVERY_DEADLINE_MS =
  PRODUCER_CONNECT_TIMEOUT_MS + PRODUCER_RECONNECT_MAX_DELAY_MS + 1000;

async function pollUntilReady(
  baseUrl: string,
  deadlineMs = READY_RECOVERY_DEADLINE_MS,
  pollIntervalMs = 40
): Promise<{ status: number; body: { status: string; redis: string; worker: string } }> {
  const startedAt = Date.now();
  let lastStatus = 0;
  let lastBodyText = '';

  while (Date.now() - startedAt < deadlineMs) {
    const res = await fetch(`${baseUrl}/ready`);
    lastStatus = res.status;
    lastBodyText = await res.text();
    if (res.status === 200) {
      return {
        status: res.status,
        body: JSON.parse(lastBodyText) as { status: string; redis: string; worker: string },
      };
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  assert.fail(
    `GET /ready did not recover to 200 within ${deadlineMs}ms (elapsed=${Date.now() - startedAt}ms, lastStatus=${lastStatus}, lastBody=${lastBodyText})`
  );
}

interface RedisOutageProxy {
  proxyUrl: string;
  simulateOutage: () => void;
  restore: () => void;
  close: () => Promise<void>;
}

async function createRedisOutageProxy(targetRedisUrl: string): Promise<RedisOutageProxy> {
  const parsed = new URL(targetRedisUrl);
  if (parsed.protocol !== 'redis:') {
    throw new Error(`createRedisOutageProxy supports redis:// URLs only, got ${parsed.protocol}`);
  }
  const targetHost = parsed.hostname || '127.0.0.1';
  const targetPort = Number(parsed.port || '6379');
  let allowConnections = true;
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((clientSock) => {
    if (!allowConnections) {
      clientSock.destroy();
      return;
    }
    const upstream = net.connect(targetPort, targetHost);
    activeSockets.add(clientSock);
    activeSockets.add(upstream);

    const dropPair = () => {
      activeSockets.delete(clientSock);
      activeSockets.delete(upstream);
      clientSock.destroy();
      upstream.destroy();
    };

    clientSock.on('error', dropPair);
    upstream.on('error', dropPair);
    clientSock.on('close', dropPair);
    upstream.on('close', dropPair);

    clientSock.pipe(upstream);
    upstream.pipe(clientSock);
  });
  server.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as net.AddressInfo;
  const proxyParsed = new URL(targetRedisUrl);
  proxyParsed.hostname = '127.0.0.1';
  proxyParsed.port = String(addr.port);

  return {
    proxyUrl: proxyParsed.toString(),
    simulateOutage() {
      allowConnections = false;
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
    },
    restore() {
      allowConnections = true;
    },
    async close() {
      allowConnections = false;
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('Phase 4 Item 6: dist/server.js boots without GITHUB_PRIVATE_KEY or GROQ_API_KEY and even when Redis is unreachable', async () => {
  const serverEntry = path.resolve(process.cwd(), 'dist', 'server.js');
  const testPort = await getUnusedLocalPort();
  const deadRedisPort = await getUnusedLocalPort();

  const child = spawn(process.execPath, [serverEntry], {
    cwd: os.tmpdir(),
    env: {
      PATH: process.env.PATH ?? '',
      PORT: String(testPort),
      GITHUB_WEBHOOK_SECRET: 'api-only-secret',
      GITHUB_APP_ID: '4737427',
      REDIS_URL: `redis://127.0.0.1:${deadRedisPort}`,
      READY_CHECK_TIMEOUT_MS: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c: Buffer) => {
    stdout += c.toString('utf8');
  });
  child.stderr.on('data', (c: Buffer) => {
    stderr += c.toString('utf8');
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`API boot timeout. stdout=${stdout} stderr=${stderr}`)),
        10000
      );
      const check = () => {
        if (stdout.includes(`Server listening on port ${testPort}`)) {
          clearTimeout(timeout);
          resolve();
        }
      };
      child.stdout.on('data', check);
      child.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited prematurely (${code}). stderr=${stderr}`));
      });
    });

    // /health stays 200 {"status":"ok"} even while Redis is down and no worker runs
    const healthRes = await fetch(`http://127.0.0.1:${testPort}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { status: 'ok' });

    // /ready reports 503 not_ready while Redis is unreachable
    const readyRes = await fetch(`http://127.0.0.1:${testPort}/ready`);
    assert.equal(readyRes.status, 503);
    const readyBody = (await readyRes.json()) as { status: string; redis: string; worker: string };
    assert.equal(readyBody.status, 'not_ready');
    assert.equal(readyBody.redis, 'unavailable');
    assert.equal(readyBody.worker, 'offline');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
  }
});

test('Phase 4 Item 6 (Redis integration): API enqueues to Redis fast (202), reports /ready worker heartbeat, and recovers 503->202 on Redis outage', async (t) => {
  const testRedisUrl = getTestRedisUrl();
  if (!(await probeTestRedis(testRedisUrl))) {
    t.skip(`WSL2 test Redis not reachable at ${testRedisUrl}`);
    return;
  }

  const queuePrefix = `cs_api_${crypto.randomBytes(4).toString('hex')}`;
  const queueName = `q_${crypto.randomBytes(4).toString('hex')}`;
  const outageProxy =
    new URL(testRedisUrl).protocol === 'redis:'
      ? await createRedisOutageProxy(testRedisUrl)
      : null;
  const redisCfg = loadRedisQueueConfig({
    REDIS_URL: outageProxy ? outageProxy.proxyUrl : testRedisUrl,
    QUEUE_NAME: queueName,
    QUEUE_PREFIX: queuePrefix,
    ENQUEUE_TIMEOUT_MS: '1500',
  });
  const config = createTestConfig({
    redis: redisCfg,
    readyCheckTimeoutMs: 1000,
    workerHeartbeatTtlSec: 30,
  });

  const queueHandle = createReviewQueue(redisCfg);
  const workerConn = createRedisWorkerConnection({ redisUrl: testRedisUrl });
  const server = await startTestServer({
    config,
    queueHandle,
    logger: { log: () => {}, error: () => {} },
  });

  try {
    // 1. /health === 200 immediately; /ready === 200 with worker: 'offline' once producer finishes initial connect
    const h = await fetch(`${server.baseUrl}/health`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { status: 'ok' });

    const rOffline = await pollUntilReady(server.baseUrl, READY_RECOVERY_DEADLINE_MS);
    assert.equal(rOffline.status, 200);
    assert.deepEqual(rOffline.body, { status: 'ready', redis: 'connected', worker: 'offline' });

    // 2. Worker heartbeat flips /ready worker field to 'online' and clearing flips back to 'offline'
    await writeWorkerHeartbeat(workerConn, redisCfg, 'worker-test-1', 30);
    const rOnline = await fetch(`${server.baseUrl}/ready`);
    assert.equal(rOnline.status, 200);
    assert.deepEqual(await rOnline.json(), { status: 'ready', redis: 'connected', worker: 'online' });
    await clearWorkerHeartbeat(workerConn, redisCfg);

    // 3. Valid webhook enqueues fast (202) with no worker running
    const t0 = Date.now();
    const body = JSON.stringify(
      buildPullRequestPayload({ pullNumber: 21, headSha: 'a'.repeat(40) })
    );
    const first = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'deliv-api-1',
    });
    assert.equal(first.status, 202);
    assert.ok(Date.now() - t0 < 500);
    const firstBody = first.body as { status: string; outcome: string; jobId: string };
    assert.equal(firstBody.status, 'accepted');
    assert.equal(firstBody.outcome, 'enqueued');

    // Duplicate delivery returns 202 duplicate from Redis state
    const dup = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: body,
      secret: config.githubWebhookSecret,
      event: 'pull_request',
      deliveryId: 'deliv-api-1',
    });
    assert.equal(dup.status, 202);
    assert.equal((dup.body as { status: string }).status, 'duplicate');

    // 4. Own check_run/check_suite ignored safely using GITHUB_APP_ID
    const ownCheck = await sendSignedWebhook({
      baseUrl: server.baseUrl,
      rawBody: JSON.stringify({
        action: 'completed',
        check_run: { id: 99, app: { id: 4737427 } },
      }),
      secret: config.githubWebhookSecret,
      event: 'check_run',
      deliveryId: 'deliv-own-check',
    });
    assert.equal(ownCheck.status, 202);
    assert.equal((ownCheck.body as { status: string }).status, 'ignored');

    // 5. Real Redis TCP outage returns 503 on /ready and webhook enqueue, then recovers within bound -> 200 / 202
    if (outageProxy) {
      outageProxy.simulateOutage();

      const outageReady = await fetch(`${server.baseUrl}/ready`);
      assert.equal(outageReady.status, 503);
      assert.deepEqual(await outageReady.json(), {
        status: 'not_ready',
        redis: 'unavailable',
        worker: 'offline',
      });

      const outageHealth = await fetch(`${server.baseUrl}/health`);
      assert.equal(outageHealth.status, 200);

      const outageWebhookBody = JSON.stringify(
        buildPullRequestPayload({ pullNumber: 22, headSha: 'b'.repeat(40) })
      );
      const outageWebhook = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: outageWebhookBody,
        secret: config.githubWebhookSecret,
        event: 'pull_request',
        deliveryId: 'deliv-outage-recover',
      });
      assert.equal(outageWebhook.status, 503);

      outageProxy.restore();

      const rRecovered = await pollUntilReady(server.baseUrl, READY_RECOVERY_DEADLINE_MS);
      assert.equal(rRecovered.status, 200);
      assert.deepEqual(rRecovered.body, { status: 'ready', redis: 'connected', worker: 'offline' });

      // Redelivering the exact deliveryId rejected during outage succeeds once Redis recovers
      const recoveredWebhook = await sendSignedWebhook({
        baseUrl: server.baseUrl,
        rawBody: outageWebhookBody,
        secret: config.githubWebhookSecret,
        event: 'pull_request',
        deliveryId: 'deliv-outage-recover',
      });
      assert.equal(recoveredWebhook.status, 202);
      const recoveredBody = recoveredWebhook.body as { status: string; outcome: string };
      assert.equal(recoveredBody.status, 'accepted');
      assert.equal(recoveredBody.outcome, 'enqueued');
    }
  } finally {
    outageProxy?.restore();
    await queueHandle.queue.obliterate({ force: true }).catch(() => {});
    await server.close();
    await outageProxy?.close();
    await closeRedisConnection(workerConn, 500);
    await cleanupNamespace(testRedisUrl, queuePrefix);
  }
});

test('Phase 4 Item 6: /ready flips 200 -> 503 -> 200 when Redis probe flips unavailable and recovers', async () => {
  const config = createTestConfig();
  let redisHealthy = true;

  const server = await startTestServer({
    config,
    enqueueFn: async () => ({ outcome: 'enqueued', jobId: 'j_ok' }),
    readinessCheckFn: async () =>
      redisHealthy
        ? { ready: true, redis: 'connected', worker: 'offline' }
        : { ready: false, redis: 'unavailable', worker: 'offline' },
    logger: { log: () => {}, error: () => {} },
  });

  try {
    assert.equal((await fetch(`${server.baseUrl}/ready`)).status, 200);
    redisHealthy = false;
    assert.equal((await fetch(`${server.baseUrl}/ready`)).status, 503);
    assert.equal((await fetch(`${server.baseUrl}/health`)).status, 200);
    redisHealthy = true;
    assert.equal((await fetch(`${server.baseUrl}/ready`)).status, 200);
  } finally {
    await server.close();
  }
});
