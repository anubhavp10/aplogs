import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { classify, deliverySender, policies, postDelivery, retryAfterMs, retryDelay } from "../src/delivery.ts";

test("classification stops permanent responses and exhausted retries", () => {
  for (const status of [200, 201, 202, 204, 299]) {
    assert.deepEqual(classify(status, 1, policies.demo), { outcome: "acknowledged", status });
  }
  for (const status of [301, 307, 400, 401, 403, 404, 409, 422]) {
    assert.deepEqual(classify(status, 1, policies.demo), { outcome: "http_error", status });
  }
  for (const status of [408, 429, 500, 503, 599]) {
    assert.equal(classify(status, 1, policies.demo, 2000).retryInMs, 2000);
    assert.equal(classify(status, 4, policies.demo, 2000).retryInMs, undefined);
  }
  for (const origin of ["http://example.com", "https://a.test/path", "https://user@a.test", "file:///"]) {
    assert.throws(() => deliverySender(origin, policies.normal));
  }
});

test("bounded retry hints and the minimum normal outage window", (t) => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retryAfterMs("2"), 2000);
  assert.equal(retryAfterMs(new Date(now + 4000).toUTCString(), now), 4000);
  for (const invalid of [null, "-1", "1.5", "garbage", new Date(now - 1000).toUTCString()]) {
    assert.equal(retryAfterMs(invalid, now), 0);
  }
  assert.equal(retryDelay(policies.demo, 1, retryAfterMs("9999")), policies.demo.capMs);
  const { baseMs, attempts, capMs } = policies.normal;
  let minimum = 0;
  for (let n = 1; n < attempts; n++) {
    const ceiling = Math.min(capMs, baseMs * 2 ** (n - 1));
    minimum += ceiling * 0.8;
    const ms = retryDelay(policies.normal, n);
    assert(ms && ms >= ceiling * 0.8 && ms <= ceiling);
  }
  assert(minimum > 20 * 60_000);
  assert.equal(retryDelay(policies.normal, attempts), undefined);
  t.diagnostic(`Minimum scheduled wait across ${attempts} attempts is ${minimum / 1000} seconds`);
});

test("real HTTP keeps identifiers, caps response bytes, blocks redirects and aborts a stalled body", async (t) => {
  const claim = {
    sessionId: randomUUID(), deliveryId: randomUUID(), eventId: randomUUID(), destinationId: randomUUID(),
    generation: 0, attemptNumber: 1, leaseToken: randomUUID(), leaseExpiresAt: new Date(Date.now() + 30000),
  };
  const payload = { receiver: "fulfillment", sourceEventId: "evt-1", contentType: "application/json",
    body: Buffer.from('{ "order_id": 1 }') };
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), payload.body);
    assert.equal(req.headers["x-event-id"], payload.sourceEventId);
    assert.equal(req.headers["x-delivery-id"], claim.deliveryId);
    assert.equal(req.headers.authorization, `Bearer ${claim.leaseToken}`);
    requests.push(req.url ?? "");
    switch (requests.length) {
      case 1:
        res.writeHead(429, { "Retry-After": "3" });
        res.end("overloaded");
        break;
      case 2:
        res.writeHead(307, { location: "/should-never-run" });
        res.end();
        break;
      case 3:
        res.end(`\0${claim.leaseToken}${"💡".repeat(3000)}`);
        break;
      case 4:
        res.writeHead(200);
        res.write("partial");
        break;
      default:
        res.writeHead(422, { connection: "close" });
        res.end("permanent");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const send = () => postDelivery(origin, claim, payload, policies.demo);
  const busy = await send();
  assert.equal(busy.retryInMs, 3000);
  assert.equal(busy.responsePreview, "overloaded");
  const redirect = await send();
  assert.equal(redirect.outcome, "http_error");
  assert.equal(redirect.retryInMs, undefined);
  const large = await send();
  assert(large.responsePreview);
  assert(large.responsePreview.startsWith("[redacted]"));
  assert(Buffer.byteLength(large.responsePreview) <= 4096);
  assert(!large.responsePreview.includes(claim.leaseToken));
  const stalled = await send();
  assert.equal(stalled.outcome, "unknown");
  assert("errorCode" in stalled && stalled.errorCode === "deadline_exceeded");
  assert(stalled.durationMs && stalled.durationMs >= 1450 && stalled.durationMs < 2800);
  const permanent = await send();
  assert.equal(permanent.retryInMs, undefined);
  assert.equal(permanent.responsePreview, "permanent");
  assert.deepEqual(requests, Array(5).fill("/api/demo/receivers/fulfillment"));
  t.diagnostic(`HTTP 429 scheduled in ${busy.retryInMs} ms, preview ${Buffer.byteLength(large.responsePreview)} bytes, stalled body aborted after ${stalled.durationMs} ms`);
  server.closeAllConnections();
  server.close();
  await once(server, "close");
  // Use a fresh origin so the HTTP client cannot reuse a half closed connection.
  const unused = createServer();
  unused.listen(0, "127.0.0.1");
  await once(unused, "listening");
  const port = unused.address();
  assert(port && typeof port !== "string");
  unused.close();
  await once(unused, "close");
  const offline = await postDelivery(`http://127.0.0.1:${port.port}`, claim, payload, policies.demo);
  assert.equal(offline.outcome, "network_error");
  assert(offline.retryInMs);
});
