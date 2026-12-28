# Aplogs | Architecture

```text
Sender ── POST /api/ingress/{sourceId} ──▶ Next.js
                                             │ authenticate and validate
                                             ▼
                                  PostgreSQL transaction
                                  1 event + N deliveries
Sender ◀──── 202 and receipt ─────────────── commit
                                             │ due rows
                                             ▼
                                    Node.js worker
                                   /              \
                          Fulfillment HTTP     Audit Log HTTP
                                   \              /
                                    attempts + state
                                             ▼
                                  PostgreSQL ──▶ Inbox and reports
```

The web service hosts the UI, ingress and two fixed HTTP simulators. A separate worker polls PostgreSQL even when the browser closes. Keeping the queue in the event database lets one transaction commit the payload and its routing decisions. There is no second queue write that can fail after acknowledgment.

## From event to attempt

1. **Accept.** A demo session owns a source, destinations and subscriptions. A source key authenticates external requests. The lab can also use its session cookie and same-origin mutation header. [Ingress](src/ingress.ts) inserts the original bytes and selected metadata, reserves storage and creates one delivery per subscribed destination. A new event with no route rolls back with 422.
2. **Deduplicate.** The unique key is session, source and sender event ID. Concurrent submissions converge on one committed event. Identical bytes return the stored receipt and its original delivery IDs, even after routing changes. Different bytes return 409. A sender that loses a response can safely retry the same ID and bytes.
3. **Claim.** The [worker](src/worker.ts) uses a short [queue transaction](src/db/queue.ts) with `FOR UPDATE SKIP LOCKED`. It writes a 30-second lease and an open attempt before HTTP starts. A single dispatcher runs up to eight sends concurrently and allows four in flight per destination. A slow Fulfillment receiver leaves capacity for Audit Log.
4. **Record.** The [HTTP client](src/delivery.ts) uses a 1.5-second deadline, disables redirects and bounds response previews to 4 KiB. A 2xx acknowledges the delivery. Network failures, timeouts, 408, 429 and 5xx can retry. Backoff doubles with jitter and honors valid `Retry-After` within the cap. Other HTTP errors and exhausted retries stop for review.

## Lost replies and worker crashes

A receiver can commit a write just before the connection fails. A worker can also die after sending but before saving the reply. On a heartbeat, the worker reclaims expired leases, closes the open attempt as **unknown** and schedules another attempt if budget remains. Completion checks the generation, lease token and expiry under lock so a late result cannot overwrite newer work.

The relay uses at-least-once delivery semantics with a finite retry budget. A receiver can see an event more than once, see events out of order or remain unavailable through every attempt. Receivers should commit a deduplication key with the business write. The [Fulfillment simulator](src/db/fulfillment.ts) keys its record by session and delivery ID and logs creation or reuse per attempt. The delivery ID survives retries and manual recovery. Separate events for one order still have different IDs.

## Recovery and scale

[Recovery](src/db/recovery.ts) snapshots delivery IDs and versions for one destination. Confirmation locks the preview, rechecks each selection and advances the generation on eligible failures. It saves the run and items in the same transaction. Repeating the confirmation returns the existing run. Each item records its generation’s outcome, so a later replay preserves the old report.

The [Railway burst](tests/acceptance/railway.md) averaged 19.6 accepted events per second. At 100 times that rate, two routes would produce about 3,900 new deliveries per second before retries. I would expect the single dispatcher to fall behind first. It claims one delivery per transaction and has eight HTTP slots. Watch the oldest due row per destination, claim latency and database pool waits.

Before adding workers, give each destination a shared set of slot rows. Lock a free slot and the delivery together, then release the slot on completion or lease expiry. Today two dispatchers could both count the same free slot. Load-test that change with one slow receiver and one healthy receiver.
