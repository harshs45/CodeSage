import 'dotenv/config';

import express, { Request, Response } from 'express';
import crypto from 'crypto';
import githubApp from './github';
import { ReviewInput } from './types';
import { reviewPullRequest } from './reviewer/reviewAgent';

const app = express();

const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';

// Check environment variables
console.log('GITHUB_APP_ID:', process.env.GITHUB_APP_ID);
console.log(
  'PRIVATE KEY LOADED:',
  !!process.env.GITHUB_PRIVATE_KEY
);

app.use(express.json());


// Health check
app.get('/health', (req: Request, res: Response) => {
  res.json({
    status: 'ok',
  });
});


// GitHub Webhook
app.post(
  '/webhook/github',
  async (req: Request, res: Response) => {
    try {
      const signature =
        req.headers['x-hub-signature-256'];

      // Check GitHub signature
      if (
        !signature ||
        typeof signature !== 'string'
      ) {
        return res.status(401).json({
          error: 'Missing signature',
        });
      }

      const payload = JSON.stringify(req.body);

      const expectedSignature =
        'sha256=' +
        crypto
          .createHmac(
            'sha256',
            WEBHOOK_SECRET
          )
          .update(payload)
          .digest('hex');

      // Check signature lengths before timingSafeEqual
      if (
        signature.length !==
        expectedSignature.length
      ) {
        return res.status(401).json({
          error: 'Invalid signature',
        });
      }

      const isValid =
        crypto.timingSafeEqual(
          Buffer.from(signature),
          Buffer.from(expectedSignature)
        );

      if (!isValid) {
        return res.status(401).json({
          error: 'Invalid signature',
        });
      }

      // Get GitHub event
      const event =
        req.headers['x-github-event'];

      console.log(
        'GitHub event:',
        event
      );

      // Get installation ID
      const installationId =
        req.body.installation?.id;

      if (!installationId) {
        console.log(
          'No installation ID found'
        );

        return res.status(200).json({
          received: true,
        });
      }

      console.log(
        'Installation ID:',
        installationId
      );

      // Get authenticated Octokit instance
      const octokit =
        await githubApp.getInstallationOctokit(
          installationId
        );

      if (event === 'pull_request') {
        const owner = req.body.repository?.owner?.login;
        const repo = req.body.repository?.name;
        const pull_number = req.body.pull_request?.number;
        const title = req.body.pull_request?.title;

        if (owner && repo && pull_number) {
          console.log('PR detected:');
          console.log(`Owner: ${owner}`);
          console.log(`Repository: ${repo}`);
          console.log(`PR Number: ${pull_number}`);
          console.log(`PR Title: ${title}`);

          // Fetch PR details
          const { data: prData } = await octokit.rest.pulls.get({
            owner,
            repo,
            pull_number,
          });
          console.log(`PR fetched: ${prData.title}`);

          // Fetch changed files with pagination
          const changedFiles = await octokit.paginate(octokit.rest.pulls.listFiles, {
            owner,
            repo,
            pull_number,
            per_page: 100,
          });
          console.log(`Changed files: ${changedFiles.length}`);

          // Log metadata for each file
          for (const file of changedFiles) {
            console.log(`--- File: ${file.filename} ---`);
            console.log(`Status: ${file.status}`);
            console.log(`Additions: ${file.additions}`);
            console.log(`Deletions: ${file.deletions}`);
            console.log(`Changes: ${file.changes}`);
            if (file.patch) {
              console.log(`Patch:\n${file.patch}`);
            } else {
              console.log('Patch: (not available)');
            }
          }

          // Build ReviewInput & execute AI review
          const reviewInput: ReviewInput = {
            owner,
            repo,
            pull_number,
            title,
            files: changedFiles.map((file) => ({
              filename: file.filename,
              status: file.status,
              additions: file.additions,
              deletions: file.deletions,
              changes: file.changes,
              patch: file.patch,
            })),
          };

          const findings = await reviewPullRequest(reviewInput);

          console.log('\n================ CODE SAGE REVIEW ================');
          console.log(`PR: ${title}`);
          console.log(`Repository: ${owner}/${repo}`);
          console.log(`Findings: ${findings.length}\n`);

          for (const finding of findings) {
            console.log(`Severity: ${finding.severity}`);
            console.log(`Category: ${finding.category}`);
            console.log(`File: ${finding.filename}`);
            console.log(`Line: ${finding.line !== null ? finding.line : 'null'}`);
            console.log(`Message: ${finding.message}`);
            console.log(`Suggestion: ${finding.suggestion}`);
            console.log('--------------------------------------------------');
          }
          console.log('====================================================\n');
        }
      } else {
        // Log accessible repositories for non-pull_request events
        const { data } =
          await octokit.request(
            'GET /installation/repositories'
          );

        console.log(
          'Accessible repositories:',
          data.repositories.map(
            (repo: any) =>
              repo.full_name
          )
        );
      }

      return res.status(200).json({
        received: true,
        installationId,
      });

    } catch (error) {
      console.error(
        'Webhook error:',
        error
      );

      return res.status(500).json({
        error:
          'Webhook processing failed',
      });
    }
  }
);


// Start server
app.listen(PORT, () => {
  console.log(
    `Server listening on port ${PORT}`
  );
});