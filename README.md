# ParikshaHub

[![ci](https://github.com/Nitro-Builds-Yash/parikshahub/actions/workflows/ci.yml/badge.svg)](https://github.com/Nitro-Builds-Yash/parikshahub/actions/workflows/ci.yml)

An exam platform for the (fictional) Saptagiri State Recruitment Board, covering application → fee → seat allocation → admit cards → answer-sheet scanning → scoring → normalisation → result publication. It is built so that the brief's invariants hold under retries, duplicates, crashes and restarts.

- **Optional live demo** (Algohire confirmed no deployment is needed; everything is meant to run locally with `docker compose`): **https://parikshahub-zeta.vercel.app**. Demo candidate: `APP0000001` / `1999-03-15`; staff logins below.
  The web app is served by Vercel (`vercel.json`), which proxies `/api/*` to the backend at https://parikshahub-nmvp.onrender.com. Vercel's serverless functions cannot hold the stream consumers, BullMQ workers and outbox relays this design needs, so the backend runs as one long-lived process on Render (`src/allinone.ts`, to fit a free 512 MB instance). Free tier: the first visit after 15 idle minutes takes 1–2 minutes while the backend wakes and rebuilds the demo world; `/demo-status` shows when it is ready. The real topology is `docker-compose.yml`.
- **Walkthrough video:** _to be added_
- **Docs:** [solution](docs/solution.md) · [brief coverage, line by line](docs/coverage.md) · [events and queues](docs/events.md) · [OpenAPI](docs/openapi.yaml) · [operations](docs/operations.md)

## Run it (only Docker needed)

```bash
git clone https://github.com/Nitro-Builds-Yash/parikshahub && cd parikshahub
docker compose up -d --build --wait
```

That starts Postgres, Redis, RustFS (S3), 5 services, 5 workers, the simulators (payment gateway, scanning hubs, SMS, WhatsApp, departments) and the web UI.
Open **http://localhost:8080**.

| Component | Port | Notes |
|---|---|---|
| web (UI + `/api/<service>/…` router) | 8080 | the only port a browser needs |
| registration-api | 3001 | applicants, payments, logins |
| allocation-api | 3002 | centres, allocation, admit cards, QR check |
| scoring-api | 3003 | scan ingestion, review queue, answer keys, publication |
| results-api | 3004 | result lookups, merit list |
| notifications-api | 3005 | SMS/WhatsApp receipts, department pull API |
| simulators | 4000 | payment gateway, scanning hubs, virtual clock |
| RustFS console | 9001 | minioadmin / minioadmin |

## Demo logins

| Role | Login | Lands on |
|---|---|---|
| Controller of examinations | `controller` / `controller-demo` | exam control room: whole pipeline, review queue, fault switches |
| Subject expert | `expert` / `expert-demo` | answer key versions, publish provisional/final, objections by question |
| Scanning hub | `hub` / `hub-demo` | broken/resumed and duplicate uploads, rescans, batch status |
| Finance | `finance` / `finance-demo` | money collected and refunded, payments waiting on the bank |
| Department | `department` / `department-demo` | signed selection notices per revision (DEPT-01 to DEPT-40), merit list |
| Candidate | `APP0000001` / `1999-03-15` in the demo world; otherwise application number + date of birth ("Seed applicants" prints a few as `sampleLogins`) | fee, seat, admit card (with photo change), result, objections, messages |

On the sign-in form, "Board staff" shows one button per staff role that fills in its demo login. The demo world includes 28 paid objections (16 upheld and refunded), so the finance and expert desks have real numbers.

The staff screen ("exam control room") shows the live pipeline, applications to notifications, with each stage's buttons. Its fault switches make the gateway, SMS vendor or a department misbehave, or kill a worker, so you can watch the invariants hold. Candidates see their journey as a row of OMR bubbles, and their result as their own answer sheet, with the questions the final key changed circled.

## Tests, scenarios, load test

```bash
docker compose run --rm tests npm test                                   # unit + property tests
docker compose run --rm tests npm run scenario -- all --seed 42          # every scenario, then all invariants
docker compose run --rm tests npm run scenario -- s04 s11 --seed 7 --n 3000
docker compose run --rm tests npm run test:live                          # scenarios as vitest tests
docker compose run --rm tests npm run load -- --n 3000 --duration 15     # result-lookup load test
```

Scenarios are seeded and repeatable. Each starts from a clean slate, injects its faults (gateway timeouts and duplicate callbacks, broken uploads, duplicate batches, corrupt images, killed workers), then checks all ten invariants: I1–I9 against the databases and the simulators' ledgers, I10 (privacy) by probing every per-candidate endpoint with another candidate's token, other staff roles and no token.

**On demand against the live system:** sign in as `controller`, open **Run scenarios** in the control room, pick a scenario, seed and size, and run it. It uses the same runner (`scenarios/run.ts`) as the CLI and CI, against the running services, and shows the log and every invariant check; the demo data is rebuilt when it finishes. The same is available as `POST /control/scenarios` (controller token). On the free live backend everything runs in one process, so scenarios that kill a worker run without the kill there; the kills are real under `docker compose` and in CI.

The same runs on every push in GitHub Actions (`.github/workflows/ci.yml`), from a fresh clone.

## Scale, kill, restart

```bash
docker compose up -d --scale scoring-worker=3 --scale allocation-worker=2   # more workers
docker compose kill allocation-worker                                       # kill one (docker compose start allocation-worker brings it back)
docker compose stop scoring-api scoring-worker                              # scenario 12: results still served
docker compose exec redis redis-cli set chaos:kill:scoring-worker 1         # crash it mid-job; compose restarts it (what the runner does)
docker compose logs -f allocation-worker | grep <trace-id>                  # follow one request across services
```

Every HTTP response carries `x-trace-id`. The same id is on every log line, job and event that request caused.

## Rebuild the results read model from history (scenario 18)

```bash
docker compose run --rm tests npm run rebuild:results
```

## Layout

```
src/shared/         outbox, inbox consumer, queues, clock, tracing, auth, S3, events catalogue
src/services/<svc>/ schema.ts (Drizzle), api.ts, worker.ts + domain logic
src/simulators/     payment gateway + scanning hub simulators, clock control
src/web/            edge server (+ on-demand scenario runs);  web/ = React + Vite UI
src/allinone.ts     every service in one process, for the free live backend
src/demo.ts         builds the demo world
drizzle/<svc>/      migrations per service schema
scenarios/          runner, scenarios, invariant checks
tests/              unit/property tests, live scenario tests
load/               result-lookup load test
```
