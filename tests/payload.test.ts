import assert from "node:assert/strict";
import test from "node:test";
import { formatPayload, maskCredentials, maskPayload, maskPreview } from "../src/app/payload.ts";

test("mask escaped keys, nested credentials, and source and session keys before display", () => {
  const key = `apk_${"x".repeat(43)}`;
  const cookie = `aps_${"y".repeat(43)}`;
  const raw = '{"pass\\u0077ord":[{"text":"private"}],"API-key":123,"nested":{"secret":false},"visible":"ok"}';
  assert.deepEqual(JSON.parse(maskPayload(raw)), {
    password: "[redacted]", "API-key": "[redacted]", nested: { secret: "[redacted]" }, visible: "ok",
  });
  assert.equal(maskCredentials(`${key} ${cookie}`), "[redacted] [redacted]");
  assert.equal(maskPayload('{"note":"Bearer private"}'), '{"note":"[redacted]"}');
});

test("preserve large integers, duplicate keys, escapes and whitespace in the original", () => {
  const raw = ' { "x":9007199254740993, "x":"\\"a,{}: b", "list":[[],true,null,1e-5] } ';
  assert.equal(maskPayload(raw), raw);
  const pretty = formatPayload(raw);
  assert(pretty);
  assert.match(pretty, /9007199254740993/);
  assert.equal(pretty.match(/"x"/g)?.length, 2);
  assert.deepEqual(JSON.parse(pretty), JSON.parse(raw));
});

test("bound indentation for deep input and handle a full size body", () => {
  const nested = `${"[".repeat(5000)}0${"]".repeat(5000)}`;
  assert.equal(formatPayload(nested), null);
  const body = `{"x":"${"x".repeat(262136)}"}`;
  assert.equal(body.length, 262144);
  assert.equal(maskPayload(body), body);
  assert.equal(JSON.parse(formatPayload(body) ?? "").x.length, 262136);
});

test("mask credentials in JSON and incomplete response previews", () => {
  assert.equal(maskPreview('{"password":"private","status":"ok"}'), '{"password":"[redacted]","status":"ok"}');
  assert.equal(maskPreview('{"password":"private'), "[redacted]");
  assert.equal(maskPreview("<b>unavailable</b>"), "<b>unavailable</b>");
});

test("keep author names visible while masking authentication and passphrase fields", () => {
  const payload = maskPayload('{"author":"Sam","auth":"canary","passphrase":"canary"}');
  assert.deepEqual(JSON.parse(payload), { author: "Sam", auth: "[redacted]", passphrase: "[redacted]" });
});

test("limit indentation growth while keeping a maximum size unbroken value searchable", () => {
  const nested = "[".repeat(32) + Array(9000).fill("0").join(",") + "]".repeat(32);
  assert.equal(formatPayload(nested), null);
  const input = JSON.stringify({ start: "needle", text: "", end: "needle", password: "test-only" });
  const body = input.replace('"text":""', `"text":"${"x".repeat(262144 - Buffer.byteLength(input))}"`);
  assert.equal(Buffer.byteLength(body), 262144);
  const safe = maskPayload(body);
  const formatted = formatPayload(safe);
  assert(formatted);
  for (const view of [safe, formatted]) {
    assert.equal(view.match(/needle/g)?.length, 2);
    assert(!view.includes("test-only"));
    assert.deepEqual(JSON.parse(view), JSON.parse(safe));
  }
});
