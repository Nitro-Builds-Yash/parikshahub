# Operations

Measured numbers come from this repo's load test and scenario runs (a 2-vCPU, 8 GB machine, one process per service). Everything else is labelled as an estimate.

## Deployed setup

**What is live now (demo, free tiers):**

| Piece | Where | Notes |
|---|---|---|
| Web app | Vercel, https://parikshahub-zeta.vercel.app | Static React build (`vercel.json`). `/api/*` and `/demo-status` are proxied to the backend. |
| Backend | Render web service, https://parikshahub-nmvp.onrender.com | Every service, worker, relay and simulator in one Node process (`src/allinone.ts`) to fit 512 MB. Internal services listen on loopback; only the web port is public. Chaos switches are off. |
| Postgres | Render Postgres (free) | One schema per service, same migrations as compose. |
| Redis | Render Key Value (`noeviction`) | Streams, BullMQ queues, clock offset, caches. |
| Object storage | In-process S3 (s3rver) on the instance disk | Ephemeral: the demo world (150 candidates) is rebuilt on every boot. |

Vercel cannot host the backend: its functions are short-lived, and this design needs long-running stream consumers, BullMQ workers and outbox relays. The free backend sleeps after 15 idle minutes; the first request then takes 1–2 minutes.

**Production-shaped setup** (the one the numbers below assume): one VM (4 vCPU, 8 GB) running the same `docker-compose.yml` as local, with Caddy in front of `web:8080` for HTTPS. The web container is the only public entry. It serves the UI and routes `/api/<service>/…`. The payment-gateway simulator is not reachable from outside, and simulator controls (faults, clock) need a controller token. Postgres, Redis (AOF on) and RustFS use Docker volumes.

For the real board this becomes managed Postgres (with a read replica for staff reporting), managed Redis with AOF + replica, S3 + CDN for cards and snapshots, and the services on a container platform with per-service autoscaling. The compose file maps 1:1 onto that.

## Admit card release (9 lakh cards, 9 lakh downloads in 48 h)

| | Number | Source |
|---|---|---|
| Allocation of 9 lakh candidates | **1.3 s** CPU (pure function) | unit test `allocates 9 lakh…` |
| Card generation per worker process (concurrency 4) | **~85 cards/s** | scenario s04 (1,500 cards) |
| 9 lakh cards with 8 workers | **~22 min** (≈ 680/s) | estimate from the line above |
| PDF size | ~4.2 KB, so 9 lakh ≈ **3.8 GB** | measured |
| Downloads | 9 lakh / 48 h = 5/s average; assume 20× peak = **~100/s** | estimate |

- **What scales:** `allocation-worker` replicas (`--scale allocation-worker=8`). Bulk jobs are 50 cards each, so new workers pick up work at once, and urgent single-card jobs (photo change, centre move) wait for at most one small job per worker.
- **What breaks first:** PDF rendering CPU, then S3 write throughput. The status endpoint serves "where is my card" with one indexed query plus a 5-second cached progress figure, so it stays cheap while generation runs (scenario 6).
- **How the queue drains:** `admit-cards` waits in Redis at 4 jobs per worker at a time. If S3 slows, jobs retry with back-off, and none are lost (stalled jobs are re-queued). The `card_dirty` sweep regenerates anything a crash missed.
- **Next step at real scale:** serve PDFs through presigned S3 URLs behind a CDN rather than streaming through allocation-api.

## Result day (20 lakh lookups in the first hour, 9 lakh notifications in 30 min)

Load test (`npm run load`), one results-api process, 200 distinct candidates:

| Connections | Req/s | p50 ms | p99 ms | Errors |
|---|---|---|---|---|
| 10 | 2,975 | 2 | 12 | 0 |
| 50 | 4,079 | 10 | 27 | 0 |
| 100 | 4,012 | 22 | 53 | 0 |
| 200 | 4,246 | 43 | 197 | 0 |
| 400 | 4,317 | 64 | 731 | 0 |

Same test in GitHub Actions (CI runner, all containers on one VM), from the latest green run:

| Connections | Req/s | p50 ms | p99 ms | Errors |
|---|---|---|---|---|
| 10 | 5,473 | 1 | 4 | 0 |
| 50 | 6,382 | 7 | 12 | 0 |
| 100 | 6,486 | 14 | 26 | 0 |
| 200 | 6,358 | 29 | 111 | 0 |
| 400 | 6,305 | 55 | 500 | 0 |

Throughput flattens at about 6,400 req/s from 50 connections. Beyond 200 connections only latency grows, so that is where one process starts to struggle.

- **Need:** 20 lakh in an hour ≈ **556/s** average. Assume 3× in the first minutes ≈ **1,700/s**.
- **Where it struggles:** one process saturates at about 4,000 req/s, and p99 climbs past 200 concurrent connections. So **3 results-api replicas** cover the peak with headroom.
- **First lookups (cache cold):** each candidate's first lookup reads their row and works out their selection in Postgres. Selection needs their merit position, but only the first `posts` (3,240) positions can be selected, so the count stops there and walks the `(revision, rank, candidate_id)` index. Measured on a 9-lakh-row revision: **50 ms** per lookup without the index (it scanned the whole revision; 9 lakh first lookups would need ~45,000 CPU-seconds), **0.3–2.6 ms** with it. The load test's cold pass asks every candidate once with empty caches. Each request reads its row and its selection from Redis in one `MGET`.
- **Why it holds:** lookups touch only the results schema and Redis (rows of a revision are immutable, cached 1 h). Scoring can be stopped entirely (scenario 12). The snapshot is imported before the announced minute; at the minute, nothing heavy happens, only the visibility check flips.
- **Notifications:** SMS at 100/s takes **2.5 hours** for 9 lakh, which cannot meet "within 30 minutes". So each wave gets an SMS budget of what the vendor can send before the deadline (1,44,000 with 20% headroom) and the other ~7.5 lakh go WhatsApp-first (D23, scenario 19). WhatsApp then has to sustain ~420/s for 30 minutes; it is the cost line that grows. A second SMS vendor would shrink it.

## How marks and money stay correct

- **Money:** one order per applicant and purpose; the order id is the gateway idempotency key; a timed-out charge is never retried; SUCCESS is final from any source; a settlement sweep every 15 s turns any extra capture into exactly one refund (unique `txn_id`). Checked by invariant I1 against the gateway's own ledger.
- **Marks:** one mark per (sheet, key version) by primary key; scoring is a pure function; publication refuses to run unless every sheet is scored against every shift's FINAL key; each published row carries sheet SHA-256 + key version + normalisation version.

## Monitoring and alerts

All logs are JSON (pino) with `service` and `traceId`. Alert on:

| Signal | Why | Threshold (start) |
|---|---|---|
| `ALERT` log lines (`dead-letter` queue, `dlq:events` stream) | a job or event gave up after retries | any |
| `alert.raised` events (`corrupt_sheet`, `sheet_conflict`) | a person must rescan or decide | any |
| Outbox lag: `count(*) where published_at is null` per schema | relay or Redis trouble | > 1,000 or oldest > 60 s |
| Queue depth and oldest-waiting age per queue | workers too few or stuck | admit-cards oldest > 10 min |
| `payment_orders` in PENDING > 15 min | gateway or reconciler problem | > 0 |
| Stream consumer-group pending count | a consumer is failing | > 1,000 |
| results-api p99 latency and 5xx rate | result day | p99 > 500 ms, 5xx > 0.1% |

## Rough monthly cost (estimate)

| Item | Monthly (₹) |
|---|---|
| Demo VM 4 vCPU / 8 GB | ~2,500 |
| Production, normal months: 2 app VMs + managed Postgres + Redis + S3 (~50 GB) | ~35,000 |
| Production, exam and result months: +8 card workers for a day, +3 results replicas, CDN egress for ~9 lakh PDFs and 20 lakh lookups | +15,000 |
| SMS (9 lakh × 2 sends a year at ~₹0.20) / WhatsApp (~₹0.80) | ~1.8 lakh to 7 lakh per year, by channel mix |
