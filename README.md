# Aplogs

Aplogs stores incoming webhooks in PostgreSQL and delivers each one independently to Fulfillment and Audit Log. If Fulfillment goes down, you can see which orders may be affected, leave automatic retries running, and recover only the deliveries that stopped.

[Open the Railway demo](https://web-production-f8501f3b.up.railway.app) · [Product decisions](PRODUCT.md) · [Architecture](ARCHITECTURE.md) · [Measured results](tests/acceptance/railway.md)

## Try an outage

1. Choose **Open demo** and go to **Demo lab**. Each browser session gets its own source and two simulated HTTP receivers. Tabs in the same browser profile share that session for 24 hours.
2. Set **Fulfillment** to **Failing**, leave **Audit Log** healthy and choose **Send 1 event**. Open the event from **Inbox**. Look for a 503 on Fulfillment and a 200 on Audit Log.
3. Set Fulfillment back to **Healthy** while it is retrying. Close the tab and reopen it in the same profile. The worker runs independently. Check the new attempt and the unchanged Audit Log history.
4. For bulk recovery, leave Fulfillment failing, send **100 events**, and wait until automatic attempts stop. Restore it to Healthy, review the failed Fulfillment deliveries, select a batch and confirm. Reopen the run under **Reports** to check progress, distinct orders and attempts.

For a lost response, select Fulfillment’s **Process then time out** mode and send one fresh event. Leave the mode active through the retry. The detail view shows the first attempt creating a fulfillment before the deadline expires, then the next attempt reusing that record.

## Run locally

Use Node.js 24.10 or later in the 24.x line, npm and PostgreSQL. The commands below use Bash with PostgreSQL client tools and a local role allowed to create databases.

```bash
npm ci
createdb aplogs
createdb aplogs_test
cp .env.example .env.local
```

Set both database URLs in `.env.local` using the [example settings](.env.example). Use the same database role and host as `createdb`. Then run the following in the first terminal.

```bash
npm run db:migrate
npm run dev
```

Start the worker from the repository root in a second terminal.

```bash
npm run worker
```

Open [localhost:3000](http://localhost:3000). Opening the demo creates its routes automatically. The worker also runs migrations at startup. For a production build, use `npm run build` followed by `npm start` for the web process and keep the worker running separately.

| Variable | Where | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Web and worker | Same PostgreSQL database for both processes. |
| `WORKER_HEARTBEAT_MS` | Both | Use the same interval, default `10000`. Three missed intervals mark the worker stale. |
| `RECEIVER_ORIGIN` | Worker | Bare web origin, locally `http://127.0.0.1:3000`. Set the deployed HTTPS origin without a trailing slash or path in production. |
| `RETRY_PROFILE` | Worker | For a short walkthrough set `demo` before startup. It allows four attempts. The default `normal` allows 11 attempts and took about 24 minutes to exhaust in the Railway burst. |
| `TEST_DATABASE_URL` | Tests | Separate disposable PostgreSQL database. Tests create and drop temporary schemas. |

`GET /api/health` checks the web process. `GET /api/ready` checks PostgreSQL and the worker heartbeat. If readiness returns 503, check the worker logs, its receiver origin and the database shared by both services.

## Send a webhook from Bash

In **Demo lab**, create a source key and copy the webhook URL. The key appears once. Replacing it invalidates the previous key. Use synthetic data only. The app stores original request bytes even when the inspector masks a value.

```bash
read -rp 'Webhook URL: ' url
read -rsp 'Source key: ' APLOGS_KEY
printf '\n'
curl -i "$url" \
  -H "Authorization: Bearer $APLOGS_KEY" \
  -H 'Content-Type: application/json' \
  -H 'X-Event-Id: demo-payment-42' \
  --data-raw '{"type":"payment.succeeded","order_id":"order-42"}'
```

Expect **202** with a receipt and two delivery IDs. Repeat the same request for **200** and the original receipt. Changing even whitespace under the same event ID returns **409**. Use a new ID for a new event. To check storage, append the returned `receiptId` to the source URL as shown below.

```bash
read -rp 'Receipt ID: ' receipt
curl -i "$url/receipts/$receipt" -H "Authorization: Bearer $APLOGS_KEY"
unset APLOGS_KEY
```

Ingress accepts an uncompressed UTF-8 JSON object up to 256 KiB. Supply a stable `X-Event-Id` of 1–255 visible ASCII characters without spaces or commas. Optional `order_id` groups related deliveries. Each session can accept 1,000 new events or 32 MiB of payloads, whichever comes first. The ingress budget is 300 requests per minute per session. A temporary 429 includes a retry delay.

## Verify the behavior

Set `TEST_DATABASE_URL` first. Run these scripts one at a time because the HTTP suites share the Next.js build directory. They start their own loopback services.

| Command | Coverage |
| --- | --- |
| `npm run check` | Lint, types and Node tests. Database checks can skip without a test URL. |
| `npm run test:ingress` | Concurrent duplicates, rollback, routing changes and burst reconciliation against PostgreSQL. |
| `npm run test:isolation` | Slow receiver alongside healthy traffic. |
| `npm run test:resilience` | Worker crashes, lost responses, fulfillment deduplication and recovery races. |
| `npm run test:reports` | Persistent outcomes, order counts and historical attempts. |
| `npm run test:demo` | Session boundaries, request budgets, credential masking and demo ingress. |

The [Railway run](tests/acceptance/railway.md) accepted 100 separate requests in **5.114 seconds** with 16 concurrent senders. The browser lab uses six. To repeat the ID check, save every 202 response, fetch each receipt, then compare the event and delivery IDs against every inbox page before and after recovery. The measured session had 101 events including the short outage check, 202 unique deliveries and zero ID discrepancies.

This is a synthetic sandbox with fixed destinations and generic Bearer authentication. Real provider signatures, arbitrary customer endpoints and permanent account history are outside its scope. A session expires after 24 hours. An acknowledgment confirms an HTTP response. Check the receiving system before repeating a business action whose outcome is uncertain.
