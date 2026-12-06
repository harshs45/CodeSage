import 'dotenv/config';
import { createApp } from './app';
import { loadApiConfig } from './config';
import { createReviewQueue } from './queue/reviewQueue';
import { redactRedisUrl } from './redis/connection';

function startServer(): void {
  const config = loadApiConfig(process.env);

  // Startup must never fail if Redis is temporarily unreachable or build Groq/GitHub private key clients.
  console.log(
    `CodeSage API starting (port=${config.port}, appId=${config.githubAppId}, queue=${config.redis.queueName}, redis=${redactRedisUrl(config.redis.redisUrl)})`
  );

  const queueHandle = createReviewQueue(config.redis, { logger: console });
  const codeSageApp = createApp({
    config,
    queueHandle,
    logger: console,
  });

  const server = codeSageApp.app.listen(config.port, () => {
    console.log(`Server listening on port ${config.port}`);
  });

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
    void codeSageApp.shutdown().finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => handleSignal('SIGTERM'));
  process.on('SIGINT', () => handleSignal('SIGINT'));
}

startServer();
