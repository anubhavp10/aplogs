# Railway acceptance run, Step 22

The public deployment ran commit `a5c85e0`. The local Step 21 commit was ahead of the deployed branch. The worker initially lacked `RECEIVER_ORIGIN`. Setting it to the deployed web origin restored readiness. The normal retry policy stayed active.

The measured run used one fresh synthetic session from 16:19:04 to 16:44:30 UTC on 2026-12-27. The client used HTTP with the app closed. A separate preliminary session accepted another 101 synthetic events. Its client exited after checking ingress and automatic recovery, leaving its burst in the failing simulator. The figures below cover only the complete session.

| Check | Observed result |
| --- | --- |
| Short outage | Fulfillment returned 503, then 200 within 4.397 seconds from first attempt start. Audit Log returned 200 once. |
| Burst | 100 separate requests with 16 senders, 100 HTTP 202 responses in 5.114 seconds. Stored receipt timestamps spanned 4.106 seconds. |
| Replay | Identical bytes returned HTTP 200 and the same receipt. Changed bytes under the same ID returned 409. |
| Independent delivery | Audit Log acknowledged all 100 burst deliveries within 6.001 seconds of the first stored burst event. All 100 Fulfillment deliveries were still retrying at the same observation. |
| Exhaustion | Each burst delivery to Fulfillment recorded 11 HTTP 503s. The last failure finished 24 minutes 22.288 seconds after the first burst receipt. |
| Bulk recovery | Preview IDs matched exactly the 100 failed Fulfillment deliveries across 50 distinct orders. The report progressed through 5, 53, 54 and 100 acknowledgments in 6.121 seconds. Zero skipped, zero failed. |
| Attempt history | The original 1,100 burst failures remained visible alongside 100 successful recovery attempts. All 101 Audit Log deliveries retained one attempt each. |
| Background work | The worker heartbeat advanced throughout the run. All 51 inbox samples reported a healthy worker and 202 deliveries. Both readiness checks passed. |

## ID reconciliation

The client retained every 202 response. It looked up each receipt using the isolated source, then fetched the event histories and every inbox page before and after bulk recovery. The deployed receipt handler joins PostgreSQL events to deliveries by session and event. These checks used the deployed read APIs.

All 101 source event IDs matched 101 distinct stored receipt IDs. All 202 delivery IDs matched their receipt and destination, with one Fulfillment and one Audit Log row per event. Both snapshots had zero missing, extra, duplicate or mismatched IDs. The final snapshot had 202 acknowledged rows. Each recovered delivery retained its original ID and added a single HTTP 200 in the recovery generation.

The local delivery ledger is in `.local/step-22-deliveries.csv`. Each row includes the event, receipt, order, delivery and destination IDs, the receiver, the state before and after recovery, and HTTP statuses for each generation.
