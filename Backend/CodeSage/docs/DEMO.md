# CodeSage Phase 4 Hybrid Architecture — Live Demo Runbook

## Architecture Under Demo
```text
Developer opens PR (harshs45/CodeSage)
  -> GitHub Webhook
  -> Render API (`npm start`, `NODE_ENV=production`)
       HMAC SHA-256 verify -> validate -> filter -> BullMQ enqueue -> HTTP 202
  -> Free-Tier Cloud Redis (TCP/TLS, `maxmemory-policy=noeviction`, identifiers only)
  -> Local Windows Worker (`npm run start:worker`)
       GitHub App auth -> numeric repo lookup -> Check Run (in_progress)
       -> 6 specialist agents via Groq (<=2 concurrent, Redis TPM/RPM + 429 cooldown)
       -> mergeAgentFindings -> publish Check Run + inline annotations
```

---

## Before Starting: Laptop Hygiene & Sleep Settings
1. **Sync folder warning:** Keep `E:\CodeSage` and any GitHub App `.pem` private key files **outside** OneDrive, Dropbox, or Google Drive folders to avoid file locks and accidental secret sync.
2. **Disable Windows AC sleep during the demo** (run in an elevated or regular PowerShell terminal):
   ```powershell
   powercfg /change standby-timeout-ac 0
   powercfg /change hibernate-timeout-ac 0
   ```
   After the demo finishes, restore normal sleep timeouts (for example `30` minutes standby, `60` minutes hibernate):
   ```powershell
   powercfg /change standby-timeout-ac 30
   powercfg /change hibernate-timeout-ac 60
   ```

---

## Step 1: Wake Render Free-Tier API (~1 Minute Before Demo)
Render's free tier spins down idle web services after ~15 minutes of inactivity, which can cause a cold-start timeout on GitHub's webhook delivery (`10s` limit).
1. Open your Render `/health` URL in a browser or curl it ~60 seconds before triggering webhooks:
   ```powershell
   Invoke-RestMethod https://<your-render-api>.onrender.com/health
   ```
   Expected: `{ "status": "ok" }`.
2. Check readiness before starting the worker:
   ```powershell
   Invoke-RestMethod https://<your-render-api>.onrender.com/ready
   ```
   Expected before worker startup: `{ "status": "ready", "redis": "connected", "worker": "offline" }`.
3. If any webhook timed out while Render was waking up, recover it safely once online:
   ```powershell
   cd E:\CodeSage\Backend\CodeSage
   npm run recover:deliveries -- --dry-run
   npm run recover:deliveries
   ```

---

## Step 2: Run Pre-Flight Checks Locally
In `E:\CodeSage\Backend\CodeSage` (with your laptop `.env` populated):
```powershell
npm run preflight
```
Confirm `PASS` across Node `>=24`, worker env vars, Redis connectivity + `noeviction`, GitHub App auth, Groq reachability (`openai/gpt-oss-120b`), and `RENDER_HEALTH_URL`.

---

## Step 3: Start the Local Windows Worker (Foreground Terminal)
```powershell
npm run start:worker
```
The startup banner prints sanitized versions, queue name, redacted Redis host, concurrency (`workerConcurrency=1`, `maxModelCalls=2`), limits, and timeouts.
Verify Render readiness flips to `"worker": "online"`:
```powershell
Invoke-RestMethod https://<your-render-api>.onrender.com/ready
```

---

## Step 4: Main End-to-End PR Review Demo
1. Open or push a commit to a test PR on `harshs45/CodeSage` containing seeded findings across security, logic, database, accessibility, performance, and code quality.
2. Watch the sequence:
   - GitHub App webhook deliveries tab shows **HTTP `202`** (`status: "accepted"`).
   - Worker terminal prints one sanitized line per stage (`STAGE_START`, `STAGE_CHECK_RUN_STARTED`, agent progress, `REVIEW COMPLETE`, `STAGE_COMPLETED`) with `deliveryId`, `jobId`, `checkRunId`, repo, PR, and head SHA.
   - Inspect job metadata in Redis cleanly without exposing source/findings:
     ```powershell
     npm run inspect:job -- <deliveryId-or-jobId>
     ```
   - On GitHub PR Checks tab, open **CodeSage Review**: verify consolidated summary, severities, specialist breakdown, coverage (`FULL`/`PARTIAL`), and inline annotations.

---

## Step 5: NO-FALSE-SUCCESS Demo (Worker Offline -> Queue -> Recovery)
1. Stop the worker cleanly with `Ctrl+C` (`SIGINT`, `<8s` grace shutdown).
2. Confirm `/health` still returns `{"status":"ok"}` and `/ready` reports `"worker":"offline"`.
3. Push a new commit to the PR on `harshs45/CodeSage`.
4. Show the audience:
   - GitHub webhook still succeeded quickly with **`202`**.
   - GitHub PR shows **NO completed review and NO fake success Check Run**.
   - `npm run inspect:job -- <deliveryId>` shows the job safely **`waiting`** in Redis.
5. Restart the worker:
   ```powershell
   npm run start:worker
   ```
6. Show the worker picking up the waiting job automatically and publishing the **CodeSage Review** Check Run **exactly once**.

---

## Step 6: Optional Kill-Mid-Review / Reconciler Demo
1. Start a PR review and wait for `STAGE_CHECK_RUN_STARTED` (so GitHub shows `CodeSage Review` `in_progress`).
2. Press `Ctrl+C` (or close the console window -> `SIGHUP`): graceful shutdown completes the open Check Run truthfully as `neutral` (`Review interrupted`) and releases all Redis locks/semaphore slots within `<8s`.
3. *(Hard crash note)*: If you kill Node forcefully (Task Manager / `Stop-Process -Force`) or lose power/sleep past lock expiry, shutdown hooks do not run; when `npm run start:worker` restarts, BullMQ stall recovery (`stalledInterval=60000`) and the orphan Check Run reconciler (`Queue.upsertJobScheduler`) close or resume the Check Run cleanly without duplicating annotations.
