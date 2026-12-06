# ParikshaHub: solution document

Athota Yashwanth, take-home for Algohire, December 2026.

This document covers the requirements I derived from the brief, the conflicts I found and what I decided, the architecture, the key decisions as short records, which scenarios pass, known limitations, and how I used AI.

---

## 1. What I built first, and why

The brief rewards correctness under failure first. So I built the **spine** before any breadth: a transactional outbox, an idempotent event consumer, and a database where invariants are **constraints**, not `if` statements. Then I added the parts that move money, seats and marks, and only then the parts that talk to the outside world (SMS, WhatsApp, departments) and the screens.

Order of work: shared core → payments (S1) → allocation and admit cards (S2–S5) → ingestion and scoring (S7, S10, S11, S16) → results read model (S12, S18) → scenario runner, property tests, load test → notifications and department webhooks (S13, S14) → objections, attendance, event versioning (S9, S15, S17) → UI.

---

## 2. Requirements I derived

| # | Requirement | Where it comes from | How it is met |
|---|---|---|---|
| R1 | Retrying a payment never starts a second charge | Finance: "gateway times out" | One order per (applicant, purpose); order id is the gateway idempotency key; a timed-out charge is **never retried**, only status-queried |
| R2 | Gateway truth is reconciled, not trusted from one channel | Finance: callback and status query disagree | Reconciler polls PENDING orders; settlement sweep reads the gateway's capture report |
| R3 | A double capture is refunded exactly once | Invariant 1 | `refunds.txn_id` is unique; refund job is idempotent at the gateway by refund id |
| R4 | Seat capacity cannot be exceeded even by a buggy process | Invariant 2 | Seats are rows; an assignment points to a seat; `(run, seat)` and `(run, candidate)` are unique |
| R5 | Allocation is a pure function of its input | Controller: "same result" | Pure `allocate()`; input and output hashes stored per run; VERIFY runs compare them |
| R6 | A centre cancellation moves only its candidates | Controller + S3 | A derived run: everyone else keeps their exact seat; moved candidates keep their shift where possible |
| R7 | Admit cards are versioned; old versions are invalid everywhere | Invariant 8, old-photo incident | Card fingerprint = (seat, photo version); new version invalidates older ones in the same transaction; QR reads that table |
| R8 | Urgent card work never waits behind bulk work | S5, Priorities | BullMQ priority 1 vs 10, bulk split into 50-card jobs |
| R9 | A sheet is identified by its printed serial; its image is stored once | Invariant 4, scanning agency | `sheets.serial` primary key; images content-addressed by SHA-256 |
| R10 | Uploads are resumable at sheet granularity | Scanning agency: "uploads break halfway" | Manifest first, then per-sheet PUT; `GET batch` returns what is missing |
| R11 | Answer keys and normalisation are data with versions | Architecture section | `keys(shift, version, stage)`, `norm_runs`; every mark row names its key |
| R12 | Every published mark is traceable | Invariant 5 | Each result row carries sheet serial + SHA-256, key version, normalisation version |
| R13 | Publication is gated on completeness | Invariant 6, last year's 3rd-shift key | `readiness()` blocks unless every shift's latest key is FINAL and every sheet is scored against it |
| R14 | Results are served by something that does not depend on scoring | S12, IT cell outage | Results service imports immutable snapshots into its own read model |
| R15 | Nobody sees a result before the minute; everyone sees it at the minute | Chairman | Visibility is a per-request comparison with a shared clock; no pre-warming of caches that could leak |
| R16 | Corrections are new numbered revisions, never edits | Invariant 7 | `results.revisions`; lookups return the full revision history with reasons |
| R17 | Time is controllable | Architecture section | Shared virtual clock (offset in Redis) used by every service |
| R18 | One trace id across request, job and event | Architecture section | `x-trace-id` → `job.data._trace` → `envelope.traceId`, logged on every line |
| R19 | Fee-waived applicants never touch the gateway | Facts: "full waiver for eligible applicants" | Waived applicants become ready at application; no order is created for them |
| R20 | A silent SMS drop is detected and the candidate reached another way, once per channel | IT cell, invariant 9 | No receipt within a timeout → WhatsApp once; deliveries keyed (notification, channel) (D20) |
| R21 | 9 lakh told within 30 minutes despite a 100/s SMS vendor | Facts: result day | SMS budget per wave, overflow WhatsApp-first (D23, S19) |
| R22 | A department learns of every selection change, even after downtime | Departments, invariant 7 | Signed webhooks retried with back-off for as long as it takes, plus a pull API (D21, S14) |
| R23 | An objection is charged once and refunded exactly once if upheld | Finance, invariant 1 | ₹100 per question through the same order/refund path as the fee; refund keyed by the captured txn (D22, S9) |
| R24 | Late or out-of-order attendance never scores an absent candidate's sheet | S15 | Attendance records ordered by the centre's own sequence; sheets of absent candidates flagged and withheld (D19) |
| R25 | Merit is reproducible to the last tie | Facts: merit | Normalised mark (2 dp) desc, fewer wrong answers, earlier DOB; then a shared rank, listed by candidate id (D9) |
| R26 | The helpdesk can answer "where is my card" and "why did my marks change" without engineers | Candidate helpdesk | Card status with progress (S6); per-question change list between key versions on the result page and in lineage (S10) |

---

## 3. Conflicts and open questions, and what I decided

1. **"A published result must never be wrong" vs. "if we ever correct one…"** (Chairman). Both hold if a result is never *edited*. A correction is a new revision with a reason, visible to the candidate (R16). Nothing is overwritten.

2. **"Same data, same result" vs. "a centre cancels three days before"** (Controller). Re-running the full allocation after a cancellation would reshuffle thousands of people. Decision: determinism means *the same inputs and the same sequence of recorded changes give the same result*. A cancellation produces a **derived run** from the active run, and that is deterministic too (property-tested).

3. **Accessibility vs. "seats by preference, then application time".** If ground-floor seats go first-come-first-served, a late accessible applicant may find none left. Decision **D4**: accessible candidates are placed first, still honouring their own preference order. Others use upper-floor seats first.

4. **Callback vs. status query disagree** (Finance). Decision **D5**: `SUCCESS` from either source is final, because money moved. `FAILED` is only believed from the status query. A capture with no callback at all is caught by the settlement sweep.

5. **What if a candidate cannot be seated in any of their 3 districts?** The brief is silent. Decision **D6**: never silently seat them elsewhere. They are reported as unallocated on the run for the controller to decide.

6. **When must scoring wait for unreadable sheets?** (S8). Decision **D12**: raw scoring never waits. Each readable sheet is scored as it arrives. **Normalisation and publication must wait**, because a shift's mean and SD depend on every sheet in it. `readiness()` lists exactly what is blocking.

7. **Two correct answers / dropped question** (Experts). Any accepted answer scores +1. A dropped question gives **every** candidate +1, including blanks and wrong answers, as the brief says.

8. **More than one bubble filled on a question.** Not covered by the brief. Decision **D7**: treated as wrong (−0.25), shown as `M` in the breakdown.

9. **Normalisation edge cases.** Not covered by the brief. Decision **D8**: population SD; a shift with SD 0 gets the overall mean; rounding half away from zero; ranking uses the rounded mark (the brief ranks "by normalised marks", which are defined as rounded).

10. **Tie after normalised mark, wrong answers and DOB.** Decision **D9**: those candidates share a rank. Candidate id fixes the listing order so the merit list is reproducible.

11. **QR "anyone can check" vs. invariant 10 (no one sees another's personal details).** Decision: the public check shows valid/invalid, centre, shift, seat and a masked name. No photo, DOB or contact details.

12. **Chairman "go live at the minute, for everyone" vs. IT "20 lakh visitors in the first hour".** Data is imported before the minute (so there's no thundering herd on import), but visibility is decided per request against the shared clock. Rows of a revision are immutable, so they are cached safely once visible.

13. **SMS is cheap but drops 2% silently; WhatsApp is reliable but costs more and its receipts are late** (IT cell). The only signal for a silent drop is a missing receipt. Decision **D20**: send SMS first; if no receipt arrives within a timeout (15 s in the demo, minutes in production), send WhatsApp once. A late WhatsApp receipt only updates status, and never triggers a resend.

14. **"9 lakh notifications within 30 minutes" vs. "SMS accepts 100 a second"**. 9 lakh ÷ 100/s = 2.5 hours. SMS alone cannot meet the target. Decision **D23**: each wave of notifications gets an SMS budget, the number the vendor can send before the deadline (100/s × 30 min × 0.8 headroom = 1,44,000, minus SMS already queued). Everyone beyond the budget goes WhatsApp-first: it costs more, but it is the only way to tell 9 lakh people in 30 minutes. Either channel falls back to the other if it fails, and the rate limiter still keeps SMS under the vendor's limit. Scenario 19 proves it at scale (the window is scaled down with the candidate count).

15. **Departments "need to know at once, even if our server was down"**. Decision **D21**: push signed webhooks, retried with back-off for as long as it takes, plus a pull endpoint so a department can always catch up by itself.

16. **"A sheet uploaded for a candidate marked absent is flagged, not scored" vs. invariant 6 "published only when every sheet is scored"**. Decision **D19**: flagged sheets are withheld for inquiry and excluded from normalisation. They do not block everyone else's result. Every other sheet must still be scored against the final key.

17. **Objection refunds "exactly once"**. Decision **D22**: an objection is upheld if the first FINAL key differs from the provisional key on that question (changed answer or dropped). The refund is keyed by the order's captured transaction id, the same unique key as every other refund, so replaying the decision event cannot refund twice.

18. **Which department gets which selected candidate?** The brief doesn't say (no post preferences). Decision **D18**: the top N on the merit list (N = posts) are dealt to departments in merit order, round-robin. This stands in for real post preferences, and it only affects which department gets notified.

Open questions I would ask the board: should accessibility override preference order (D4)? Who approves a centre move outside a candidate's 3 districts (D6)? Is a candidate with an unreadable sheet allowed to be published as "withheld" so the rest can publish, or must everything wait (currently everything waits, per invariant 6)?

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph Edge
    W[web: React UI + /api router]
  end
  subgraph Services
    R[registration\napplicants, payments]
    A[allocation\ncentres, seats, admit cards]
    S[scoring\nsheets, keys, marks, normalisation]
    RS[results\nread models: results, QR checks]
    N[notifications\nSMS, WhatsApp, departments]
  end
  subgraph Workers
    RW[registration-worker\nreconcile, settle, refund]
    AW[allocation-worker\nallocate, cards]
    SW[scoring-worker\nread, score, publish]
    RSW[results-worker\nimport snapshots, card checks]
    NW[notifications-worker\nplan, send, fall back, departments]
  end
  PG[(Postgres\none schema per service)]
  RD[(Redis\nstreams = events\nBullMQ = queues\nclock)]
  S3[(S3: RustFS\nphotos, sheets,\ncards, snapshots)]
  SIM[simulators\ngateway, hubs, SMS,\nWhatsApp, departments, clock]
  W --> R & A & S & RS & N
  R & A & S & RS & N --- PG
  RW & AW & SW & RSW & NW --- PG
  R & A & S & RS -. outbox .-> RD
  RD -. applicant.ready .-> AW & SW & NW
  RD -. objection.decided .-> RW
  RD -. admit_card events .-> RSW & NW
  SW -. results.snapshot_ready .-> RSW
  RSW -. results.revision_published .-> NW
  AW & SW & RW & NW <--> RD
  A & S & RS & AW & SW & RSW --- S3
  R & RW <--> SIM
  SIM -->|sheet uploads| S
  NW -->|SMS, WhatsApp, signed webhooks| SIM
  SIM -->|delivery receipts| N
```

**Services and what each owns** (a service never reads another's schema):

| Service | Owns (schema) | Publishes | Consumes | Workers / queues |
|---|---|---|---|---|
| registration | applicants, payment orders, gateway txns, refunds | `applicant.ready`, `applicant.photo_updated`, `payment.confirmed`, `refund.issued` | `objection.decided` (refunds upheld objections) | `registration-reconcile` (sweep every 10 s, settlements every 15 s), `registration-refunds` |
| allocation | candidates (copy), centres, seats, runs, assignments, admit cards | `allocation.activated`, `admit_card.issued`, `admit_card.withdrawn` | `applicant.ready`, `applicant.photo_updated` | `allocation` (runs, concurrency 1), `admit-cards` (bulk 10 / urgent 1, dirty sweep) |
| scoring | candidates (dob), batches, sheets, reads, keys, marks, norm runs, objections, publications | `answer_key.published`, `objection.decided`, `results.snapshot_ready`, `alert.raised` | `applicant.ready`, `payment.confirmed`, `answer_key.published` (plans the re-score) | `scoring` (read, score, rescore-plan, publish) |
| results | revisions, result rows, card checks (QR read model) | `results.revision_published` (at the announced minute) | `results.snapshot_ready`, `admit_card.issued`, `admit_card.withdrawn` | consumer and announcer only |
| notifications | recipients, notifications, deliveries (one row per channel), department messages | — | `applicant.ready` (contact details), `admit_card.issued` (reissued cards), `results.revision_published` | `notify-plan`, `notify-sms` (100/s limiter), `notify-whatsapp`, `notify-sweep` (fallback, departments) |

**Why these boundaries.** Each boundary follows a hand-over in the real process, with a different owner and load profile: money (finance), seats and cards (controller), sheets and marks (scanning agency + experts), the public result-day read path (IT), and talking to the outside world (vendors and departments), which is slow, unreliable and paid per message. The results service is split out so result day can scale and survive on its own. Workers are separate containers from their APIs, so each scales and dies independently.

**How data crosses boundaries.** Small facts go as events (`applicant.ready`). Big immutable data goes as a **file in object storage plus an event that points to it, with its SHA-256** (`results.snapshot_ready`). That's how the results service gets 9 lakh rows without reading scoring's database.

---

## 5. Decision records

**D1: Broker: Redis Streams for events, BullMQ for work queues.**
Context: Redis is already required (cache). Need fan-out events with consumer groups, plus job queues with priorities, retries, back-off, a DLQ, stalled-job recovery and rate limiting. Options: RabbitMQ (good queues, priorities, DLX), Kafka (overkill to operate for 40 departments and 30 hubs), Redis. Decision: Redis Streams + BullMQ, with AOF persistence. One fewer moving part, and BullMQ gives every queue feature the brief lists out of the box. Risk: Redis durability. Mitigated because **Postgres is the source of truth**. Every event is in an outbox table that is never deleted, and every job is re-derivable by a sweeper from DB state.

**D2: Transactional outbox + inbox.**
A state change and its event are written in one DB transaction. A relay publishes outbox rows (`FOR UPDATE SKIP LOCKED`, safe with several replicas). It may publish twice, and the consumer dedupes on `(event_id, consumer)` in the same transaction as its own state change. Jobs are enqueued **after commit only**, and a sweeper re-finds anything a crash dropped (refunds, dirty cards, pending orders).

**D3: One Postgres server, one schema per service.** Cheap to run, and the boundary is still real: each service has its own migrations (Drizzle, `drizzle/<service>`) and only touches its own schema. Splitting a schema onto its own server is a connection-string change.

**D4: Accessibility-first allocation.** See conflict 3.

**D5: Gateway truth.** See conflict 4. Also: a timed-out charge is never retried. The order stays `PENDING` until the status query or a callback decides.

**D10: Results by snapshot + read model.** Publication writes one JSON-lines file per normalisation version to object storage and emits its key and SHA-256. The results worker verifies the checksum and imports it atomically as revision N. The read model can be rebuilt from the event history (S18).

**D11: Sheet identity and rescans.** Identity is the printed serial number. Same serial + same bytes = duplicate, ignored. Same serial + different bytes = conflict, alerted. Exception: if the stored image was corrupt, the new image replaces it as a **rescan**, and the old one is kept and recorded.

**D13: Cancellation as a derived run.** See conflict 2. Moved candidates keep their shift when any seat in their preferred districts allows it (tested: 44/44 kept their shift in S3).

**D14: Fault injection by an explicit chaos switch.** `SET chaos:kill:<service> 1` makes that process exit 137 mid-work. Compose restarts it. Used by the scenario runner so worker kills are automated and repeatable. Disabled unless `CHAOS_ENABLED=1`.

**D15: Virtual clock.** A single offset in Redis, refreshed every 250 ms by every service. The simulators expose `POST /control/clock` (controller token required).

**D17: Event versions.** Every event carries `version` and `minReader`. An additive change (e.g. `applicant.ready` v2 adds phone and email) keeps `minReader` at 1: old consumers read the fields they know, and new ones upcast older events. A breaking change raises `minReader`; an old consumer leaves such a message pending (not acked, not dead-lettered), and an upgraded replica in the same group picks it up. Demonstrated live in S17.

**D23: Result-day SMS budget.** See conflict 14. `smsBudget()` is unit-tested; the overflow goes to `notify-whatsapp` with its own primary delivery row, so invariant 9 (one message per channel) still holds by primary key.

**D24: VERIFY re-runs what produced the active run.** After a cancellation, the active run is derived from its parent (D-records above). A verify run now re-derives it from the parent and compares hashes, instead of comparing a fresh full allocation (which legitimately differs). The random-sequence scenario (S20) found this: "cancel, then verify" reported MISMATCH although nothing was wrong.

**D25: Selections are checkable and can be invalidated (invariant 8).** A candidate's result shows their selection in each revision (SELECTED, WITHDRAWN or NOT_SELECTED), computed with the same rule as the department notices (D18). A selected candidate gets a signed QR token (candidate, revision, department, HMAC). `GET /results/selection/verify/:token` is public and answers valid only while that selection still stands in the latest published revision; otherwise it says which revision withdrew or moved it. Checked in S14.

**D26: The QR check is a read model.** The brief wants the read models behind admit card status, result lookups and QR checks to be rebuildable from history and to stay up when the services behind them are down. Allocation emits `admit_card.issued` (v2 adds seat and masked name; additive, `minReader` 1) and `admit_card.withdrawn`. The results service keeps `results.card_checks` from those events alone, order-independently, and serves `GET /results/cards/verify/:token`, which the QR page uses. S3 stops the allocation service and checks old and new cards there, then deletes and rebuilds the read model from the event history and compares hashes. Card status and the PDF (straight from object storage) are served from the same read model too, and the web app falls back to them when allocation is down; S3 checks both with allocation stopped.

**D27: A card with no seat behind it is withdrawn.** When a run is activated, any card whose candidate has no seat in it (centre cancelled, nothing left) becomes INVALID and an `admit_card.withdrawn` event is emitted. Invariant check I8 now also fails on a valid card with no seat, or on a QR check that disagrees with the card.

**D28: The revised-key chain is driven by events and gated, never partial.** `answer_key.published` (outbox) makes the scoring worker plan the re-score (idempotent job id; the API also enqueues it as a fast path, so a crash between commit and enqueue loses nothing). Score jobs retry and only do what is missing (S11). Publication is refused with the list of blockers until every sheet is scored on the final key and the review queue is empty. The snapshot, its import and the announcement are each idempotent by revision. If any step fails, the previous published revision stays as it is; nothing half-done is ever visible. Full table: [coverage.md](coverage.md#architecture).

**D16: Admit card versions by fingerprint.** A card is current if its (seat, photo version) matches the candidate's. Re-running a batch skips current cards. A crashed `GENERATING` row is finished under the same version, so there are no gaps and no duplicates.

---

## 6. Scenario status

Run with `docker compose run --rm tests npm run scenario -- all --seed 42`. Every run starts from a clean slate, injects faults, then checks all ten invariants (I10 by probing every per-candidate endpoint with the wrong tokens).

| # | Scenario | Status | Evidence |
|---|---|---|---|
| 1 | Gateway timeout, duplicate + late callback | **Pass** | 1 capture, 1 event; forced double capture refunded once |
| 2 | Allocation at scale, accessibility, identical re-run | **Pass** | Re-run `VERIFIED` (same input + output hash). Pure allocator: 9 lakh in 1.3 s |
| 3 | Centre cancels; minimal moves; cards reissued; notified once | **Pass** | 44 moved (all kept their shift), 1,456 untouched, v2 cards, old QR invalid, each moved candidate notified once; QR checks answer from the results read model with allocation stopped; that read model rebuilt from history, identical |
| 4 | Card generation, worker killed halfway | **Pass** | All cards version 1, none missing |
| 5 | Photo update jumps the bulk run | **Pass** | v2 ready while bulk at ~15–50%; old QR invalid; nobody else regenerated |
| 6 | Card status during generation | **Pass** | 3,000 concurrent status checks, 0 errors, generation kept going |
| 7 | Upload breaks and resumes; duplicate batch | **Pass** | Resume sent only the missing half; duplicate batch stored nothing |
| 8 | Unreadable sheets to people; scoring waits only when it must | **Pass** | Readable sheets scored at once; publication waited only for the review queue |
| 9 | Objections paid and refunded exactly once | **Pass** | 240 objections, 192 upheld and refunded once (decision events replayed), 48 rejected, none refunded; repeat objection not charged |
| 10 | Revised key: re-score, re-normalise, explain | **Pass** | Candidate sees q10, 20, 30 (changed) and 40 (dropped) |
| 11 | Scoring worker crash during re-score | **Pass** | Worker killed mid-run; every sheet scored exactly once |
| 12 | Results at the minute; lookups without scoring | **Pass** | 20/20 hidden at T−2s, visible at T; 403 cross-candidate; scoring-api and scoring-worker held down (`chaos:down`) while 200 lookups all answer |
| 13 | SMS 100/s with silent drops; reach everyone; no duplicates | **Pass** | 1,500 notified in 36 s; the 41 silent drops recovered via WhatsApp; worker killed mid-run; 0 duplicates |
| 14 | Corrected revision, departments notified, one down for a day | **Pass** | Injected sign error in shift 2 normalisation; ranks changed; 20 departments with selections notified (40 configured); the down one delivered after several attempts across a (virtual) day; pull API works; selection QR codes from revision 1 that revision 2 withdrew or moved now check as NOT VALID, unchanged ones stay valid |
| 15 | Late, out-of-order attendance | **Pass** | Stale and repeated records ignored; 3 absent candidates' sheets flagged, not scored; others publish |
| 16 | Corrupt image does not block | **Pass** | 3 corrupt flagged + alerted; everything else processed; rescans recovered |
| 17 | Event shape change, old and new side by side | **Pass** | v1 and v2 replicas in one group; each compatible event handled once; breaking v3 left pending |
| 18 | Merit list deleted and rebuilt | **Pass** | Rebuilt from event history; SHA-256 identical |
| 19 | Result-day deadline (9 lakh in 30 min, SMS 100/s) | **Pass** | Window scaled to the run size; SMS-first stays inside the budget, the rest WhatsApp-first; everyone reached, 0 duplicates |
| 20 | Random action sequences (invariants 2–4) | **Pass** | Seeded sequence of re-runs, cancellations, worker kills, broken/duplicate/resumed uploads; I2–I4 checked after every step; same seed, same sequence |

Also covered: property test over 150 random worlds and random cancellation sequences (invariants 2 and 3), the live random-sequence scenario S20 (invariants 2–4 against the running system), and unit tests for scoring, normalisation, rounding and the SMS budget.

---

## 7. Known gaps, bugs and limitations

- **Scale is demonstrated scaled down.** Scenarios run with 1,500 candidates by default (`--n` raises it). The allocator is tested at 9 lakh. Other full-scale numbers in operations.md are estimates from measured rates.
- **Selection to departments is a stand-in** (D18): merit order dealt round-robin, not real post preferences.
- **The OMR "image" is simulated**: bytes with a header and JSON, not a real scan. The reading step is isolated in `readSheet()`, which is where a real OMR engine would plug in.
- **Demo-grade auth**: candidates log in with application number + DOB; staff use fixed demo passwords.
- **The simulator serves the question paper with its answers** (`/hub/paper/:shift`) so demo buttons can build keys; on a public demo that is visible to anyone. The platform's own keys need an expert or controller token.
- **The hub simulator keeps state in memory.** Restarting it loses its "good originals" for rescans. Fine for a simulator.
- **The live demo runs in one process** (`src/allinone.ts`) to fit a free 512 MB instance, with chaos kills disabled there. Worker kills are shown with docker compose and in CI.
- **Objection decisions use the first FINAL key per shift.** A second FINAL key does not re-decide objections (a deliberate choice: a refund, once made, stays made).
- Result lookups do one SQL query per uncached revision row. That's fine at about 4,000–6,400 req/s per process, depending on the machine (operations.md), but an edge cache of the immutable rows would be the next step.

## 8. Where I used AI and how I checked it

I used Claude (Anthropic) as a pair programmer for scaffolding, the first draft of most modules, and these docs. How I checked its output:

- **Every invariant is enforced by a database constraint**, so a wrong line of application code fails loudly instead of corrupting data.
- **Scenario runner + invariant checks** against the running system, with real fault injection (gateway faults, broken uploads, killed workers). Several bugs were found this way and fixed: BullMQ rejecting `:` in job ids, Postgres arrays being sent as tuples, a corrupt photo stalling card generation, and a refund job being enqueued inside a transaction that could roll back.
- **Property tests** (fast-check) for allocation and cancellation, and unit tests for the scoring arithmetic against hand-computed values.
- I read and can explain every file. Design choices (D1–D16) were discussed and decided before the code.
