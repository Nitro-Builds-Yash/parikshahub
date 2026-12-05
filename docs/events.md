# Events and queues

## Envelope

Every event has the same envelope (`src/shared/events.ts`):

```json
{ "id": "uuid", "type": "applicant.ready", "version": 1, "occurredAt": "ISO-8601",
  "traceId": "uuid", "producer": "registration-api", "data": { } }
```

- **Transport:** Redis Stream `ev:<type>`, one consumer group per consuming service. Replicas of a service share the group's work.
- **Producing:** only via the producer's transactional outbox (`<schema>.outbox`), in the same DB transaction as the state change. A relay publishes it (`XADD`) and marks it published. Delivery is at least once.
- **Consuming:** the handler runs inside a DB transaction that first inserts `(event_id, consumer)` into `<schema>.inbox`. Duplicates are skipped, so handlers take effect exactly once. `XACK` only after commit.
- **Failures:** an unacked message is reclaimed by another replica after 30 s idle (`XAUTOCLAIM`). After 5 deliveries it moves to the stream `dlq:events` with the error, and an `ALERT` log line is written. It no longer blocks the stream.
- **Ordering:** not guaranteed. Every handler is order-independent: `on conflict do nothing` for creates, and "only a newer version wins" for updates (e.g. `photo_version < new`).
- **Versions:** `version` is the shape version of `data`. Consumers upcast old versions with registered upcasters (`registerUpcaster(type, fromVersion, fn)`). A message with a **newer** version than a consumer understands is left pending, not acked and not dropped, so an upgraded replica running side by side picks it up. Producers bump the version only for breaking changes, and add optional fields without a bump.

## Catalogue

| Event | v | Producer | Consumers | Data |
|---|---|---|---|---|
| `applicant.ready` | 1 | registration | allocation, scoring | applicantId, name, dob, districtPrefs[3], needsGroundFloor, needsScribe, appliedAt, photoKey, photoVersion. Emitted once, when the fee is PAID or WAIVED |
| `applicant.photo_updated` | 1 | registration | allocation | applicantId, photoKey, photoVersion |
| `payment.confirmed` | 1 | registration | (audit) | applicantId, orderId, purpose, txnId, amountPaise |
| `refund.issued` | 1 | registration | (audit) | applicantId, orderId, txnId, refundId, reason |
| `allocation.activated` | 1 | allocation | (audit) | runId, kind (FULL / CANCELLATION), outputHash, allocated |
| `admit_card.issued` | 1 | allocation | (notifications, not built) | candidateId, version, centreId, shift |
| `answer_key.published` | 1 | scoring | (audit) | shift, keyId, version, stage |
| `results.snapshot_ready` | 1 | scoring | results | publicationId, normVersion, publishAt, reason, objectKey, sha256, rows. The rows are in the snapshot file in object storage |
| `alert.raised` | 1 | scoring | (ops) | kind (`corrupt_sheet`, `sheet_conflict`), message, ref |

## Work queues (BullMQ)

Defaults for every queue: 5 attempts, exponential back-off from 1 s, stalled-job detection (lock 30 s, check every 15 s, max 3 stalls). A job that exhausts its attempts is copied to the `dead-letter` queue with its error and logged as `ALERT`. Every job is idempotent.

| Queue | Jobs | Priority | Producer | Idempotency |
|---|---|---|---|---|
| `registration-reconcile` | `sweep` (every 10 s), `settlements` (every 15 s), `order` | — | registration | the state transition in `applyGatewayResult` is the only writer and is safe to repeat |
| `registration-refunds` | `refund`, `sweep` (every 10 s) | — | registration (after commit) | `refunds.txn_id` unique; gateway refund keyed by refund id; `PENDING → DONE` once |
| `allocation` | `run` | — | allocation-api | a run executes only from `QUEUED`; assignments inserted with `on conflict do nothing` |
| `admit-cards` | `plan`, `batch` (50 candidates), `single`, `sweep` | `single`/`sweep` **1** (urgent), `plan` 5, `batch` **10** (bulk) | allocation | card fingerprint (seat, photo version); PK `(candidate, version)` |
| `scoring` | `read`, `score` (500 sheets), `rescore-plan`, `publish` | `read` 5, `score` 10 | scoring | `marks` PK `(serial, key_id)`; reads `on conflict do nothing` |
| `dead-letter` | `dead` | — | any worker | for people |

**Back-pressure.** Producers only add jobs, and workers pull at their own concurrency (`CARD_CONCURRENCY`, `SCORING_CONCURRENCY`). When a downstream slows, jobs wait in Redis instead of being lost or pushed onto the downstream. Bulk runs are planned as many small jobs, so one slow batch never holds up the rest.

## How a department verifies a notification (designed, not built)

Each department gets a secret. Every notification is `POST`ed with the header `x-signature: hex(HMAC-SHA256(secret, timestamp + "." + body))` and `x-timestamp`. The department recomputes the HMAC, rejects a timestamp older than 5 minutes, and dedupes on the `id` in the body. The gateway callbacks in this repo use the same HMAC scheme (`src/shared/crypto.ts`).
