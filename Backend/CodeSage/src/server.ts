import 'dotenv/config';
import { Pool } from 'pg';
import { createApp } from './app';
import { loadApiConfig } from './config';
import { closeDatabasePool, createDatabasePool, redactDatabaseUrl } from './db/pool';
import { createReviewQueue } from './queue/reviewQueue';
import { redactRedisUrl } from './redis/connection';

function startServer(): void {
  const config = loadApiConfig(process.env);

  let dbPool: Pool | undefined;
  if (config.dashboardApiEnabled && config.database) {
    dbPool = createDatabasePool(config.database, console);
  }

  // Startup must never fail if Redis is temporarily unreachable or build Groq/GitHub private key clients.
  console.log(
    `CodeSage API starting (port=${config.port}, bindHost=${config.dashboardBindHost ?? 'default'}, dashboardApi=${Boolean(config.dashboardApiEnabled)}, appId=${config.githubAppId}, queue=${config.redis.queueName}, redis=${redactRedisUrl(config.redis.redisUrl)}${config.database ? `, db=${redactDatabaseUrl(config.database.databaseUrl)}` : ''})`
  );

  const queueHandle = createReviewQueue(config.redis, { logger: console });
  const codeSageApp = createApp({
    config,
    queueHandle,
    ...(dbPool ? { dbPool } : {}),
    logger: console,
  });

  const onListening = () => {
    const bindNote = config.dashboardBindHost ? ` (host=${config.dashboardBindHost})` : '';
    console.log(`Server listening on port ${config.port}${bindNote}`);
  };

  const server = config.dashboardBindHost
    ? codeSageApp.app.listen(config.port, config.dashboardBindHost, onListening)
    : codeSageApp.app.listen(config.port, onListening);

  let shuttingDown = false;
  const handleSignal = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}: initiating graceful shutdown...`);
    server.close(() => {
      console.log('HTTP server closed to new connections.');
    });
    void Promise.allSettled([
      codeSageApp.shutdown(),
      closeDatabasePool(dbPool),
    ]).finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}

startServer();
