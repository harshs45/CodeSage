# CodeSage Backend

AI-powered GitHub Pull Request code review and security assistant (Node.js, TypeScript, Express, Octokit, Groq).

## Current Scope (Phase 1 + Phase 2)

- **Webhook Verification:** Raw-body HMAC SHA-256 verification (`25mb` limit) on `POST /webhook/github`.
- **Event Filtering & Dedupe:** Processes `pull_request` (`opened`, `synchronize`, `reopened`, `ready_for_review`), skips drafts, ignores `check_run` / `check_suite` events (logging `IGNORED own check event` for CodeSage's own App ID), deduplicates via bounded TTL `x-github-delivery` cache (retrying failed deliveries).
- **Concurrency & Serialization:** Bounded global concurrency (`MAX_CONCURRENT_REVIEWS`, default `2`), per-PR serialization (`owner/repo#pr`), and immediate abort + cancellation of superseded older runs.
- **Single AI Reviewer:** Unified diff parser with `L<n>` new-side line annotation, policy exclusions, tier prioritization, strict JSON schema validation, anchored vs. unanchored finding separation, and sanitized logging.
- **GitHub Check Runs & Inline Annotations (Phase 2):**
  - Advisory-only Check Runs (`success`, `neutral`, `cancelled` — never `failure` conclusion) created against the exact PR head SHA.
  - Batched annotations (`<= 50` per request, capped at `MAX_ANNOTATIONS_PER_RUN=200`) with timeout/network reconciliation to prevent duplicates.
  - Sanitized markdown and annotations (neutralizing `@mentions`, URLs, autolinks, images, HTML, issue refs, SHAs, emoji shortcodes, and bidi/control chars).
  - Graceful `SIGTERM` shutdown attempt to close open `in_progress` Check Runs.

## Environment Variables

See [`.env.example`](.env.example). Required at startup:

- `GITHUB_WEBHOOK_SECRET`
- `GITHUB_APP_ID`
- `GITHUB_PRIVATE_KEY` (single-line `\n`-escaped without quotes in Render; `.env` may use quotes)
- `GROQ_API_KEY`
- `GROQ_MODEL`

Phase 2 optional variables:

- `CHECK_RUN_ENABLED` (default `true`; set `false` to preserve log-only Phase 1 behavior)
- `CHECK_RUN_NAME` (default `CodeSage Review`)
- `MAX_ANNOTATIONS_PER_RUN` (default `200`)
- `CHECK_RUN_REQUEST_TIMEOUT_MS` (default `15000`)
- `CHECK_RUN_PUBLISH_BUDGET_MS` (default `45000`)
- `SHUTDOWN_GRACE_MS` (default `20000`)

## Required GitHub App Permissions

- **Checks:** Read and write
- **Pull requests:** Read-only
- **Metadata:** Read-only
- **Contents:** No access

Keep only **Pull request** webhook events subscribed. After updating permissions on GitHub, the installation owner must approve the permission update before Checks API calls succeed.

## Scripts

- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run compiled server (`node dist/server.js`)
- `npm test` — Compile and run automated `node:test` suite
- `npm run verify:groq` — Verify `GROQ_MODEL` availability and JSON mode support
- `npm run replay -- --pr <N> --installation-id <ID> --sha <SHA>` — Local signed webhook replay tool
- `npm run publish:fixture -- --owner <owner> --repo <repo> --sha <headSha> [--findings 120]` — **Dev-only** tool to test Check Run annotation batching against a test repository (never runs during `npm start`; refuses to run without explicit `--owner`, `--repo`, and `--sha`)

## Known Limitations

- In-process async execution and in-memory dedupe/open-run tracking reset on process crash or restart; a hard crash can leave a Check Run `in_progress` until a new commit or redelivery closes the orphan run.
- Annotations on a Check Run are append-only in GitHub's REST API.
- Single-AI-request review limits (`30` files / `12,000` chars per patch / `60,000` total chars) produce `PARTIAL` coverage on larger PRs.
