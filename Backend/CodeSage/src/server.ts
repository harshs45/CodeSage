import 'dotenv/config';

import express, { Request, Response } from 'express';
import crypto from 'crypto';
import githubApp from './github';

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

      // Get repositories accessible
      // to the GitHub App installation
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