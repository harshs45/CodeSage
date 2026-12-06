# CodeSage Phase 4 Design Note: Distributed Concurrency Semaphore & Groq Token Budget

## 1. Overview & Goals
Under the hybrid Phase 4 architecture, multiple BullMQ review workers (or concurrent specialist dispatch slots across restarts/processes) share a single Groq API account and rate-limit quota. Phase 3 enforced these constraints in-process via `GlobalModelConcurrencyLimiter` and `ReviewBudgetTracker`. Phase 4 preserves **exact Phase 3 per-review budget fairness and 429 retry semantics** while promoting shared cross-process limits to atomic Redis Lua primitives timed exclusively by **Redis server `TIME`**.

Three orthogonal controls exist and are tested independently:
1. **Job concurrency** (`WORKER_CONCURRENCY=1`, `QUEUE_GLOBAL_CONCURRENCY=1`): BullMQ caps active PR review jobs so one PR finishes cleanly before another starts on the laptop.
2. **Distributed Model-Call Semaphore** (`src/redis/modelSemaphore.ts`, `MAX_CONCURRENT_MODEL_CALLS=2`): caps simultaneous in-flight Groq HTTP calls across all workers/processes at `<= 2`.
3. **Shared Groq Account TPM/RPM Budget & 429 Cooldown** (`src/redis/groqBudget.ts`): enforces account-wide per-minute token (`GROQ_TPM_LIMIT`) and request (`GROQ_RPM_LIMIT`) ceilings plus cross-worker 429 cooldown (`MAX_RATE_LIMIT_COOLDOWN_MS`), while **per-review token/cost budgets (`ReviewBudgetTracker`) remain in-process per job**.

---

## 2. Mapping Phase 3 Semantics to Redis

### 2.1 Why Per-Review `ReviewBudgetTracker` Stays In-Process
- `MAX_REVIEW_TOKEN_BUDGET` (24,000) and `MAX_REVIEW_COST_USD` (0.25) apply to a **single PR review job**, including per-specialist reservation buckets (`security`, `logic-bug`, `database`, `accessibility`, `performance`, `code-quality`).
- Because one BullMQ job executes inside a single worker invocation, keeping `ReviewBudgetTracker` in-process preserves exact Phase 3 priority skipping, fair per-agent reserves, unspent reserve refunds, and `mergeAgentFindings` parity with zero extra Redis round-trips.

### 2.2 Distributed Model-Call Semaphore (`R2`)
- **Redis Keys** (all under `{prefix}:{queueName}:semaphore`):
  - `slots` (Hash): `ownerToken -> expiresAtMs`
  - `fence` (String counter): monotonic integer incremented on each successful `acquire`
- **Lua Primitives (`TIME`-based)**:
  - `ACQUIRE(slotsKey, fenceKey, ownerToken, limit, leaseTtlMs)`:
    1. Calls `redis.call('TIME')` to compute `nowMs`.
    2. Scans `HGETALL slotsKey`, deleting any expired entries (`expiresAtMs <= nowMs`).
    3. If live count `< limit`, sets `HSET slotsKey ownerToken (nowMs + leaseTtlMs)`, sets a safety `PEXPIRE`, increments `fenceKey`, and returns `{ 1, liveCount + 1, fence }`. Otherwise returns `{ 0, liveCount, 0 }`.
  - `RENEW(slotsKey, ownerToken, leaseTtlMs)`:
    1. Computes `nowMs` from `TIME`.
    2. Checks `HGET slotsKey ownerToken`. If missing or `<= nowMs`, deletes if present and returns `0` (`lease_lost`).
    3. Updates `HSET slotsKey ownerToken (nowMs + leaseTtlMs)` and refreshes `PEXPIRE`; returns `1`.
  - `RELEASE(slotsKey, ownerToken)`:
    1. Calls `HDEL slotsKey ownerToken`; returns `1` only if this owner held the slot (`0` if already expired, evicted, or already released).
- **Lease-Renewal Failure Protection**:
  - While an active Groq HTTP call is running, a periodic timer (`leaseTtlMs / 3`) calls `RENEW`.
  - If `RENEW` returns `0` or errors (for example because Windows slept past `leaseTtlMs` and another worker claimed the expired slot), the limiter immediately aborts a per-call `AbortController` (`leaseSignal`), aborting the in-flight Groq request so it cannot continue unprotected.

### 2.3 Shared Groq TPM / RPM Budget & 429 Cooldown (`R1`)
Phase 3 reservation -> execution -> settlement/cancel maps directly to three explicit Redis keys under `{prefix}:{queueName}:groq`:
- `window_usage` (Hash): `{ minuteIdx, usedTokens, usedRequests }`
- `inflight_reservations` (Hash): `reservationId -> "<promptTokens>:<completionTokens>:<expiresAtMs>:<minuteIdx>"`
- `cooldown_until` (String): Redis server timestamp in ms + `PEXPIRE`

Mapping of each Phase 3 lifecycle call:
1. **`tryReserveBoundedCall` -> `RESERVE` Lua**:
   - Computes `nowMs` and `currentMinute = floor(nowMs / 60000)` via Redis `TIME`.
   - Resets `usedTokens`/`usedRequests` if `storedMinute != currentMinute`.
   - Purges expired in-flight entries (`expiresAtMs <= nowMs`) so crashed or paused workers never permanently leak TPM/RPM quota.
   - Checks `cooldown_until`: if `cooldownUntilMs > nowMs`, returns `COOLDOWN` + `waitMs`.
   - Checks `GROQ_RPM_LIMIT` (if configured): `usedRequests + liveInFlightRequests + 1 <= rpmLimit`.
   - Checks `GROQ_TPM_LIMIT` (if configured): `available = tpmLimit - usedTokens - liveInFlightTokens`. If `available < estPromptTokens + minCompletionTokens`, returns `WINDOW_EXHAUSTED` + `((currentMinute + 1) * 60000 - nowMs)`. Otherwise commits `committedCompletion = min(desiredCompletion, available - estPromptTokens)` and stores `reservationId -> ...` with expiry `nowMs + leaseTtlMs`.
   - The caller bounds `max_completion_tokens = min(perReviewCommittedCompletion, accountCommittedCompletion)`.
2. **`settleCommitment` -> `SETTLE` Lua**:
   - Looks up `HGET inflight_reservations reservationId`. If missing (expired or not owned by this caller), returns `0` (no double charge, never touches another worker's reservation).
   - Removes `reservationId` from `inflight_reservations` and adds actual `prompt_tokens + completion_tokens` (from Groq usage response, or `estPromptTokens + 0` on non-429 remote failure) to `window_usage` for the reservation's minute if still in `currentMinute`. Unused completion headroom becomes available immediately to waiting workers.
3. **`cancelCommitment` -> `RELEASE` Lua**:
   - Used on pre-dispatch abort or HTTP 429 rejection (never bills 429 rejections).
   - Owner-checked `HDEL inflight_reservations reservationId` with zero token charge added to `usedTokens`.
4. **`notifyRateLimit` -> `SET_COOLDOWN` Lua**:
   - Bounds cooldown by `MAX_RATE_LIMIT_COOLDOWN_MS`, computes `candidate = nowMs + cooldownMs` from Redis `TIME`, and extends `cooldown_until` monotonically (`if candidate > current`).
   - Subsequent dispatches on **all** workers observe `cooldownUntilMs - nowMs` via `RESERVE` / `GET_COOLDOWN` and wait cleanly (checking `signal` and `reviewDeadlineMs` before waiting).

---

## 3. Correctness Guarantees
- **Clock Independence**: Laptop sleep/wake or clock skew between Render/Windows cannot corrupt lease TTLs, cooldown windows, or 1-minute TPM/RPM resets because all timestamps come from Redis `TIME`.
- **Zero Content in Redis**: Keys hold only `ownerToken`s, integers, and UTC server-ms epoch strings; zero code, diffs, prompts, or secrets ever touch Redis.
- **Graceful Fallback When Limits Omitted**: If `GROQ_TPM_LIMIT` / `GROQ_RPM_LIMIT` are not set in `.env`, the account coordinator still coordinates distributed 429 cooldowns cleanly without guessing unverified account tier limits.
