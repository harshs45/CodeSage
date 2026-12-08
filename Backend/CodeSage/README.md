# CodeSage Backend

AI-powered GitHub Pull Request code review and security assistant (Node.js, TypeScript, Express, BullMQ, Redis, Octokit, Groq).

## Architecture (Phase 4 Hybrid)

- **Render HTTP API (`npm start`):** Raw-body HMAC SHA-256 verification (`25mb` limit), event & draft/own-check filtering, fail-fast Redis/BullMQ enqueue returning `202` (or `503` if Redis is unavailable without marking the delivery handled). Holds **only** `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID`, and `REDIS_URL` (no `GITHUB_PRIVATE_KEY` or `GROQ_API_KEY`).
- **Cloud Redis (TCP/TLS, `noeviction`):** BullMQ job queue, PR supersede hints, distributed `<= 2` model-call semaphore, shared Groq TPM/RPM budget & 429 cooldown (`TIME`-based Lua), per-review publishing locks, open Check Run state, and worker heartbeat. Holds identifiers and state markers **only** (never diffs, source code, finding messages, or secrets).
- **Local Windows Worker (`npm run start:worker`):** Consumes PR review jobs (`WORKER_CONCURRENCY=1`), resolves repositories by numeric `repositoryId`, executes all six specialist agents from Phase 3 + `mergeAgentFindings`, and publishes Phase 2 GitHub Check Runs (`<= 50` annotations per request, `<= 200` total, fingerprint deduplication on retry).

See [`docs/PHASE4_DESIGN.md`](docs/PHASE4_DESIGN.md) for distributed Redis locking/budget semantics and [`docs/DEMO.md`](docs/DEMO.md) for the live demo runbook.

## Endpoints (API Process)

- `GET /health` — Returns `{ "status": "ok" }` (never probes Redis, Groq, or GitHub).
- `GET /ready` — Probes Redis connectivity (`200` or `503`) and reports informational worker heartbeat (`"worker": "online" | "offline"`). Missing worker never fails `/health` or `/ready`.
- `POST /webhook/github` — Raw-body HMAC verification -> validation -> filter -> BullMQ enqueue -> `202` (or `503` on Redis failure).

## Environment Variables

See [`.env.example`](.env.example). Keep this repository and `.pem` private key files outside OneDrive/Dropbox/synced folders.

- **Render API required (`NODE_ENV=production` recommended on Render):**
  - `GITHUB_WEBHOOK_SECRET`, `GITHUB_APP_ID`, `REDIS_URL`
  - Ensure `GITHUB_PRIVATE_KEY` and `GROQ_API_KEY` are removed from Render once Phase 4 API is deployed and the local worker is running.
- **Local Windows Worker required:**
  - `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY` (`\n`-escaped single line), `GROQ_API_KEY`, `GROQ_MODEL` (e.g. `openai/gpt-oss-120b`), `REDIS_URL`
  - Optional console-matching Groq account limits: `GROQ_TPM_LIMIT`, `GROQ_RPM_LIMIT`

## Scripts

- `npm run build` — Compile TypeScript to `dist/`
- `npm start` — Run API server (`node dist/server.js`)
- `npm run start:worker` — Build and run local BullMQ review worker (`node dist/worker.js`)
- `npm run verify:redis` — Verify Redis version, `PING`, and `maxmemory-policy=noeviction`
- `npm run verify:groq` — Verify `GROQ_MODEL` availability and JSON mode support
- `npm run preflight` — Verify Node version, worker env vars, Redis, GitHub App auth, Groq, and Render `/health` (`PASS`/`FAIL`/`SKIPPED`)
- `npm run inspect:job -- <deliveryId|jobId>` — Print sanitized BullMQ/Check Run state for a delivery or job
- `npm run recover:deliveries -- [--dry-run] [--limit 25]` — Redeliver failed `pull_request` webhook deliveries via GitHub App API
- `npm test` — Compile and run automated `node:test` suite (`$env:TEST_REDIS_URL="redis://127.0.0.1:6379"` runs WSL2 Redis tests)
- `npm run replay -- --pr <N> --installation-id <ID> --sha <SHA>` — Local signed webhook replay tool
- `npm run publish:fixture -- --owner <owner> --repo <repo> --sha <headSha>` — Dev-only Check Run annotation batching fixture tool

## Windows Sleep Prevention for Live Demos

Run in PowerShell before starting a demo so Windows does not sleep mid-review (and restore afterwards):

```powershell
# Disable AC sleep/hibernate before demo:
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

# Restore after demo (example: 30m standby, 60m hibernate):
powercfg /change standby-timeout-ac 30
powercfg /change hibernate-timeout-ac 60
```

## Known Limitations (Phase 4)

- **No database (PostgreSQL is Phase 5):** A retried job re-runs specialist analysis unless the Check Run already completed for that SHA.
- **Laptop availability:** Reviews stay safely queued in Redis whenever the local worker is offline; Check Runs left `in_progress` by a hard kill/power loss stay open until the worker restarts and the orphan reconciler runs.
- **Free-tier Redis persistence & retention:** A cloud Redis restart can drop queued jobs whose webhooks already returned `202` (`recover:deliveries` only detects failed HTTP deliveries). Completed job retention (`2h` default) defines the duplicate-redelivery ignore window.
- **Render free-tier sleep:** Wake Render `/health` ~1 minute before demos; use `npm run recover:deliveries` if a webhook failed during cold start.

<!-- TEMPORARY PHASE 4 E2E SMOKE TEST MARKER: Safe documentation-only change for end-to-end Render + Upstash + Windows worker verification (remove before final merge). -->
