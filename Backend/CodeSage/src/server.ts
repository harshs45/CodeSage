import 'dotenv/config';
import { loadAppConfig } from './config';
import { createGitHubClients } from './github';
import { createApp } from './app';
import { createGlobalModelLimiter } from './reviewer/concurrencyLimiter';
import { createDefaultGroqClient, runPullRequestReview } from './reviewer/reviewAgent';
import { ReviewInput, ReviewResult } from './types';

function startServer(): void {
  const config = loadAppConfig(process.env);

  // Startup must never depend on Groq or GitHub reachability; log non-secret config summary only.
  console.log(
    `CodeSage starting (port=${config.port}, appId=${config.githubAppId}, model=${config.groqModel}, maxConcurrent=${config.maxConcurrentReviews}, checkRunEnabled=${config.checkRunEnabled})`
  );

  const { prClient, checksClient } = createGitHubClients({
    appId: config.githubAppId,
    privateKey: config.githubPrivateKey,
  });

  const groqClient = createDefaultGroqClient(config.groqApiKey);
  const modelLimiter = createGlobalModelLimiter(config.maxConcurrentModelCalls, {
    logger: console,
  });

  const codeSageApp = createApp({
    config,
    githubClient: prClient,
    checksClient: config.checkRunEnabled ? checksClient : undefined,
    reviewer: {
      review(
        input: ReviewInput,
        headSha: string,
        options?: { hitFileListingCap?: boolean; signal?: AbortSignal }
      ): Promise<ReviewResult> {
        return runPullRequestReview(input, {
          headSha,
          hitFileListingCap: options?.hitFileListingCap,
          signal: options?.signal,
          client: groqClient,
          modelLimiter,
          config: {
            model: config.groqModel,
            useJsonMode: config.groqUseJsonMode,
            maxFilesPerReview: config.maxFilesPerReview,
            maxCharsPerPatch: config.maxCharsPerPatch,
            maxTotalCharsPerReview: config.maxTotalCharsPerReview,
            maxUserPromptCharsPerRequest: config.maxUserPromptCharsPerRequest,
            maxFilesPerRequest: config.maxFilesPerRequest,
            maxRequestsPerReview: config.maxRequestsPerReview,
            maxConcurrentModelCalls: config.maxConcurrentModelCalls,
            maxReviewTokenBudget: config.maxReviewTokenBudget,
            maxReviewCostUsd: config.maxReviewCostUsd,
            modelInputCostPer1MTokens: config.modelInputCostPer1MTokens,
            modelOutputCostPer1MTokens: config.modelOutputCostPer1MTokens,
            maxModelOutputTokens: config.maxModelOutputTokens,
            requestTimeoutMs: config.groqRequestTimeoutMs,
            reviewDeadlineMs: config.reviewDeadlineMs,
            logger: console,
          },
        });
      },
    },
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
