import 'dotenv/config';
import { loadWorkerConfig, WorkerConfig } from './config';

export function startWorkerEntrypoint(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return loadWorkerConfig(env);
}

if (require.main === module) {
  try {
    const config = startWorkerEntrypoint(process.env);
    console.log(
      `CodeSage worker configuration validated (queue=${config.redis.queueName}, model=${config.groqModel}, workerConcurrency=${config.workerConcurrency}, maxConcurrentModelCalls=${config.maxConcurrentModelCalls}).`
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'Worker startup configuration error.');
    process.exit(1);
  }
}
