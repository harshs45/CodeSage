import { App } from '@octokit/app';

const appId = process.env.GITHUB_APP_ID;
const privateKey = process.env.GITHUB_PRIVATE_KEY;

if (!appId) {
  throw new Error(
    'GITHUB_APP_ID is not defined in .env'
  );
}

if (!privateKey) {
  throw new Error(
    'GITHUB_PRIVATE_KEY is not defined in .env'
  );
}

const githubApp = new App({
  appId,
  privateKey: privateKey.replace(
    /\\n/g,
    '\n'
  ),
});

export default githubApp;