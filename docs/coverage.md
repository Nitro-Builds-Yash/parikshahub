# Brief coverage, line by line

Every requirement-bearing line of the brief, where it is handled, and what proves it. "S" = scenario (`scenarios/scenarios.ts`, run by `npm run scenario`), "I" = invariant check (`scenarios/invariants.ts`, run after every scenario), "U" = unit/property test (`tests/unit`). Scale-downs are stated where they apply.

## Facts and constraints

| Brief | Where | Proof |
|---|---|---|
| ~9 lakh applicants, 450 centres of 200–1,200 seats, 30 districts, 3 shifts over 2 days | Allocator handles the full size in memory (`allocation/allocate.ts`); the 3 shifts and their dates are configuration (`shared/schedule.ts`), printed on the admit card | U: 9 lakh allocated in ~1.3 s. Scenarios run at 1,500 candidates (seeded) to stay fast; `--n` raises it |
| Fee ₹500, full waiver for eligible applicants | `registration/payments.ts` (`payExamFee`, waiver skips the gateway) | S1, I1 |
| Gateway confirms by callback and by status query, which disagree | Callback and reconcile sweep both go through `applyGatewayResult`; a capture after the order is paid is refunded | S1 (timeout, duplicate callback an hour late, forced double capture), I1 |
| 3 district preferences; by preference, then application time; accessibility met | `allocate.ts`: accessibility first, then `applied_at`, then id; ground floor and scribe seats | S2, I2, I3, U (random worlds) |
| Admit card: one PDF, photo, centre, shift, QR anyone can check | `allocation/cards.ts` (PDF in object storage, QR token with HMAC); public check `GET /results/cards/verify/:token` | S3, S4, S5, I8 |
| ~9 lakh downloads in 48 h | Card status is cached and single-flight; PDFs stream from object storage | S6 (3,000 concurrent checks during generation, 0 errors); operations.md numbers |
| 150 questions per shift, different paper per shift; +1 / −0.25 / 0 | `scoring/score.ts` (quarter-point integers, no float drift) | U, S10 |
| Dropped question gives everyone +1; multiple correct answers accept any | `score.ts` (`dropped`, `accept[]`) | U (both cases), S10 |
| Normalisation formula, 2 decimal places | `score.ts normalise()` (population SD, half away from zero; SD 0 → overall mean, D-record) | U (formula, rounding, zero spread), S14 |
| Merit by normalised marks; ties: fewer wrong, then earlier DOB | `normalise()` ordering, then candidate id as a last, stated resort | U (tie-break) |
| ~20 lakh lookups in the first hour | Results read model + Redis row cache, no dependency on scoring | Load test (`load/results-lookup.ts`): ~4,000–6,400 req/s per process (operations.md), S12 |
| ~9 lakh notifications within 30 minutes; SMS 100/s, drops 2% silently | SMS budget for the deadline, overflow WhatsApp-first (D23); receipt timeout falls back to WhatsApp | S13, S19, I9, U (budget) |
| ~40 departments, signed notifications | `DEPARTMENTS=40`; HMAC `x-signature` over `timestamp.body`; retries with backoff + pull API | S14, events.md (how to verify) |

## What we heard

| Who | Handled by |
|---|---|
| Chairman: never wrong, live at the exact minute for everyone, corrections visible and explained | Publication gate (I6), virtual clock and `publishAt` visibility (S12), numbered revisions with reasons and per-question explanations (S10, S14, I7) |
| Controller: no overfill, ground floor and scribes, fair, reproducible, late cancellation | Seats as rows with unique constraints (I2, I3), accessibility first, VERIFY re-runs (S2, S20), minimal-move cancellation that keeps shifts (S3) |
| Finance: timeouts, duplicate callbacks, pay once, ₹100 objections refunded exactly once | Unique order per purpose, unique refund per transaction (S1, S9, I1) |
| Scanning agency: broken uploads, duplicate batches, unreadable sheets | Resumable batches with a manifest, dedupe by serial + image hash, review queue (S7, S8, S16, I4) |
| Subject experts: provisional key, objections, revised key, two answers, dropped question | Versioned keys as data, objections decided by the final key, targeted re-score (S9, S10) |
| IT cell: 20 lakh visitors, SMS limits and drops, late WhatsApp receipts | Read model + cache, rate limiter with back-pressure, fallback after receipt timeout, SMS budget (S12, S13, S19) |
| Departments: selection list, told at once of changes, even if down | Signed push per revision, retries across a day, pull since last revision (S14) |
| Helpdesk: where is my card, why did my marks change | Card status with generation progress while it runs (S6); per-question change explanation (S10) |

## Invariants

| # | Enforced by | Checked by |
|---|---|---|
| 1 | One order per (applicant, purpose); unique refund per txn; refunds from events, idempotent | I1 after every scenario; S1, S9 |
| 2 | Seats are rows; unique (run, seat); capacity cannot be exceeded by construction | I2; S2, S3, S20; U |
| 3 | Unique (run, candidate); deterministic allocator; VERIFY re-derives the active run (D24) | I3; S2, S20 (random sequences); U |
| 4 | Sheet PK by serial, marks PK (serial, key); manifest per batch | I4; S7, S11, S16, S20 (random sequences) |
| 5 | Marks reference sheet + key version; normalised marks reference the normalisation version; lineage API | I5; S10 (`lineage.keyVersion`) |
| 6 | Readiness gate (every sheet scored on the FINAL key, review queue empty); visibility by `publishAt` on the shared clock; staff lineage hides marks before the minute | I6; S8, S12 |
| 7 | New revision per correction with reason; candidates see history; departments get signed added/removed | I7; S14 |
| 8 | Card versions by fingerprint; replaced cards INVALID; cards with no seat withdrawn (D27); QR check read model; selections checkable and invalidated (D25) | I8 (multi-valid, stale, seatless, QR disagreement); S3, S5, S14 |
| 9 | Delivery PK (notification, channel); vendor lookup by ref before resend; fallback once | I9; S13, S19 |
| 10 | Every per-candidate route is least-privilege (the candidate themself plus only the staff roles that need it) and checks the token's id; public checks show a masked name only | I10 after every scenario: 9 per-candidate endpoints probed with another candidate's token, hub and department tokens, and no token; S12 |

## Scenarios

All 18 from the brief plus S19 (result-day deadline) and S20 (random action sequences) pass in CI on every push (`.github/workflows/ci.yml`, real worker kills under docker compose) and can be run on demand against the live system from the control room ("Run scenarios") or `POST /control/scenarios`. Evidence per scenario: [solution.md §6](solution.md#6-scenario-status). Scale-downs: 1,500 candidates by default (900-seat centre → the centre's share, 12,000 objections → 240, 3 lakh sheets → 1,500).

## Architecture

| Brief | Where |
|---|---|
| Services own their data, talk through events on a broker; no service reads another's database | Five services, one Postgres schema each, events on Redis Streams; the only cross-schema reads are in the test harness (`scenarios/`), never in services |
| Workers fed by queues; scale independently; retries with back-off; dead-letter | BullMQ per worker kind (`shared/queue.ts`): 5 attempts exponential, DLQ queue; streams: DLQ after 5 deliveries; `docker compose up --scale <worker>=N` |
| Priorities: urgent work does not wait behind bulk | Job priorities URGENT/NORMAL/BULK; photo-change reissue jumps the bulk run (S5) |
| Back-pressure | SMS limiter 100/s with `RateLimitError` on 429; queues hold work; department push backoff 30 s → 1 h |
| State and announced events never disagree | Transactional outbox per schema + relay (`shared/outbox.ts`) |
| Twice, late, out of order, older or newer shape | Inbox dedupe per consumer, idempotent handlers, order-independent read models, versioned envelopes with upcasters and `minReader` (S17) |
| Long-running process: revised key → re-score → re-normalise → republish, with an answer for failure | `answer_key.published` (outbox) → `rescore-plan` job (planned from the event, idempotent job id) → `score` jobs (retry, resume what is missing; S11) → publication gate refuses until every sheet is on the final key (409 with blockers) → normalisation version → `results.snapshot_ready` (snapshot + SHA-256 in object storage) → results import (idempotent by revision) → announcement at the minute → notifications and department pushes (idempotent per revision). A failed step leaves the previous published revision in place; nothing partial becomes visible |
| Files in object storage | Sheet images, admit card PDFs, result snapshots in S3 (RustFS locally, s3rver in the one-process demo) |
| Read models for card status, results and QR checks: rebuildable, up when services behind them are down | Results: snapshot-based, rebuilt in S18, served with scoring stopped in S12. QR checks: `results.card_checks` from card events, served with allocation stopped and rebuilt in S3. Card status ("where is my card") and the PDF are also served from that read model (`/results/cards/status`, `/results/cards/pdf`); the web app falls back to them when the allocation service is down (S3 checks both with allocation stopped) |
| Answer keys and normalisation are versioned data | `scoring.keys` (version, stage, reason), `scoring.norm_runs` (parameters, fault flags) |
| Time can be told | Shared virtual clock (`clock:offset_ms`), `POST /api/simulators/control/clock`; used by S12, S14 |
| Every request, job and event traceable from one id | `x-trace-id` on every response; carried in job data and event envelopes; on every log line |

## Environment, testing, deliverables

| Brief | Where |
|---|---|
| Fresh clone to everything running with demo data, one command | `docker compose up` (README) |
| Several copies of any worker; stop, kill or restart one component | `docker compose up --scale scoring-worker=3`, `docker compose kill …`, chaos switches |
| Tests, scenario runner, load test the same way | `docker compose run --rm tests …` (README) |
| Simulators with failure switches: gateway, SMS, WhatsApp, hub, department | `src/simulators/*` (timeouts, duplicate/late callbacks, drop rate, rate limit, late receipts, broken/duplicate/corrupt/unreadable uploads, department down); every switch is in docs/openapi.yaml under `/simulators/*/control` |
| Public URL, demo data, a login for each role | https://parikshahub-zeta.vercel.app; logins in README; every staff role has its own desk |
| Automated tests for every scenario and invariant, including failures | `npm run scenario`, `npm run test:live`, CI |
| Scenario runner: one command, injects faults, checks every invariant, seeded | `scenarios/runner.ts` / `scenarios/run.ts` |
| At least one invariant tested with random sequences | U (random worlds and cancellations) and S20 (random actions against the running system, I2–I4 after every step) |
| Scaled-down load test with numbers and where it struggles | `load/results-lookup.ts`, operations.md |
| README, solution, OpenAPI + events, operations | README.md, docs/solution.md, docs/openapi.yaml, docs/events.md, docs/operations.md |
| Walkthrough video (≤ 3 min) | Linked in README |
