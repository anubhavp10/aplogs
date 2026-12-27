import { memo, useEffect, useMemo, useRef, useState } from "react";
import { type Delivery, responseLabel, retryTime, type Snapshot, states } from "./inbox-data.ts";
import { formatPayload } from "./payload.ts";
import { labels } from "./receiver-controls.tsx";
import { useLiveView } from "./use-live-view.ts";

interface Attempt extends Pick<Delivery, "outcome" | "status" | "error" | "durationMs" | "nextAttemptAt"> {
  generation: number;
  number: number;
  startedAt: string;
  finishedAt: string | null;
  fulfillmentAction: "created" | "reused" | null;
  preview: string | null;
}

interface Timeline extends Pick<Delivery, "id" | "receiver" | "state" | "nextAttemptAt" | "leaseExpiresAt"> {
  generation: number;
  runId: string | null;
  version: string;
  fulfillment: { id: string; createdAt: string } | null;
  attempts: Attempt[];
}

export interface EventView extends Pick<Delivery, "receiptId" | "eventId" | "orderId" | "receivedAt"> {
  now: string;
  worker: Snapshot["worker"];
  source: string;
  bytes: number;
  headers: Record<string, string>;
  payload: string;
  redacted: boolean;
  destinations: Timeline[];
}

function FulfillmentProof({ event }: { event: EventView }) {
  const route = event.destinations.find(d => d.receiver === "fulfillment");
  if (!route?.fulfillment) return null;
  const record = route.fulfillment;
  const attempts = route.attempts.filter(a => a.fulfillmentAction).reverse();
  return (
    <div className="fulfillment-proof">
      <div>
        <h2>Fulfillment attempts</h2>
        <ol>
          {attempts.map(a => (
            <li key={`${a.generation}/${a.number}`}>
              <strong>{route.generation > 0 && `Run ${a.generation + 1} · `}Attempt {a.number}</strong>
              <span className={a.outcome === "unknown" ? "uncertain" : ""}>
                {a.error === "deadline_exceeded" ? "Timed out · Outcome unknown" : responseLabel({ ...a, state: route.state })}
              </span>
              <small>{a.fulfillmentAction === "created" ? "Created" : "Reused"} record <code>{record.id.slice(0, 8)}</code></small>
            </li>
          ))}
        </ol>
      </div>
      <div>
        <h2>1 fulfillment record</h2>
        <strong>Verified demo fulfillment</strong>
        <code>{record.id}</code>
        <span>Created <Timestamp at={record.createdAt} /></span>
        <p>Fulfillment uses the same delivery ID on every retry. An HTTP acknowledgment alone cannot prove an order shipped.</p>
        <small>Delivery ID <code>{route.id}</code></small>
      </div>
    </div>
  );
}

function eventDelay(view: EventView) {
  return view.destinations.some(d => d.state !== "failed" && d.state !== "acknowledged") ? 1500 : null;
}

function Timestamp({ at }: { at: string }) {
  const date = new Date(at);
  return <time dateTime={at} title={date.toISOString()}>{date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  })}</time>;
}

interface HistoryProps {
  route: Timeline;
  event: EventView;
  now: number;
  reset: () => void;
  reload: () => void;
}

function Recover({ route, event, reset, reload }: HistoryProps) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const name = labels[route.receiver];
  const uncertain = !route.fulfillment && route.attempts.some(a => a.outcome === "unknown");
  const sibling = event.destinations.find(d => d.id !== route.id);

  async function confirm() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/demo/deliveries/${route.id}/recover?version=${route.version}`, {
        method: "POST", redirect: "error",
        headers: { "X-Aplogs-Demo": "1", "Idempotency-Key": key },
      });
      if (response.status === 401) return reset();
      if (response.status === 409 || response.status === 404) {
        setMessage("This selection changed. Refresh and review the delivery again.");
        setConfirmed(true);
      } else if (response.status === 202) {
        const { runId } = await response.json();
        window.location.hash = `#reports/${runId}`;
        return;
      } else {
        throw new Error();
      }
      reload();
    } catch {
      setMessage("Could not confirm recovery. Retry this confirmation safely or refresh to check the result.");
    } finally {
      setBusy(false);
    }
  }

  if (confirmed) return <p role="status">{message}</p>;
  if (!key) return (
    <button type="button" className="recover" onClick={() => setKey(crypto.randomUUID())}>
      Review recovery
    </button>
  );

  return (
    <div className="confirmation">
      <h4>Retry one delivery to {name}?</h4>
      <p>{event.orderId ? `Order ID ${event.orderId}` : "Order ID unavailable"} · Event <code>{event.eventId}</code></p>
      <p>Run {route.generation + 2} resends the original payload with the same delivery ID.
        {sibling && ` This retry skips ${labels[sibling.receiver]}.`}</p>
      {route.fulfillment && <p>Fulfillment already saved this demo record. Retrying uses the same delivery ID.</p>}
      {uncertain && <p className="uncertain">A previous attempt has an unknown outcome. Check whether {name} already processed it to avoid duplicate work.</p>}
      {event.worker !== "ok" && <p>Delivery will wait for the worker to reconnect.</p>}
      <div className="event-row">
        <button type="button" className="recover" disabled={busy} onClick={confirm}>
          {busy ? "Queueing…" : `Retry ${name}`}
        </button>
        <button type="button" disabled={busy} onClick={() => { setKey(""); setMessage(""); }}>Cancel</button>
      </div>
      {message && <p role="alert">{message}</p>}
    </div>
  );
}

function History(props: HistoryProps) {
  const { route, now, event } = props;
  const { receiver, attempts, state, nextAttemptAt, leaseExpiresAt } = route;
  return (
    <section className={`history ${state}`} aria-label={labels[receiver]}>
      <div className="event-row">
        <h3>{labels[receiver]}</h3>
        <strong className="state">{states[state]}</strong>
      </div>
      {state === "retrying" && nextAttemptAt && (
        <p>Next attempt <Timestamp at={nextAttemptAt} /> · {retryTime(nextAttemptAt, now)}</p>
      )}
      {state === "pending" && <p>{route.generation ? `Run ${route.generation + 1} queued` : "Waiting for the first attempt"}</p>}
      {state === "in_flight" && leaseExpiresAt && <p>{Date.parse(leaseExpiresAt) <= now ? "Awaiting lease recovery" : "Lease expires"} <Timestamp at={leaseExpiresAt} /></p>}
      {state === "failed" && <p>Automatic retries stopped · <a href={`#${receiver}`}>Check receiver</a></p>}
      {state === "failed" && <Recover key={route.version} {...props} />}
      {event.worker !== "ok" && nextAttemptAt && <p>Worker unavailable</p>}
      {route.runId && <p><a href={`#reports/${route.runId}`}>View recovery report →</a></p>}
      <ol>
        {attempts.map((a, index) => (
          <li key={`${a.generation}/${a.number}`} className={a.outcome ?? "sending"}
            id={`attempt-${receiver}-${a.generation}-${a.number}`} tabIndex={-1}>
            <div className="event-row">
              <strong>{route.generation > 0 && `Run ${a.generation + 1} · `}Attempt {a.number}</strong>
              <b>{responseLabel({ ...a, state })}</b>
              <span>{a.durationMs !== null ? `${a.durationMs} ms` : a.finishedAt ? "Duration unknown" : "In progress"}</span>
            </div>
            <Timestamp at={a.startedAt} />
            {a.error && <div><code>{a.error}</code>{a.outcome === "unknown" && " · Outcome unknown"}</div>}
            {a.nextAttemptAt && (index > 0 || state !== "retrying") && <div>Retry scheduled for <Timestamp at={a.nextAttemptAt} /></div>}
            {a.preview ? (
              <details>
                <summary>Response preview</summary>
                <pre>{a.preview}</pre>
              </details>
            ) : a.finishedAt && <div>No response body captured</div>}
          </li>
        ))}
      </ol>
    </section>
  );
}

const Payload = memo(function Payload({ body, bytes, redacted }: { body: string; bytes: number; redacted: boolean }) {
  const formatted = useMemo(() => formatPayload(body), [body]);
  const [original, setOriginal] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [find, setFind] = useState("");
  const [match, setMatch] = useState(0);
  const [feedback, setFeedback] = useState("");
  const highlight = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const pane = useRef<HTMLPreElement>(null);
  const value = original || !formatted ? body : formatted;
  const matches = useMemo(() => {
    if (!find) return [];
    const literal = find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const offsets: number[] = [];
    for (const result of value.matchAll(new RegExp(literal, "gi"))) offsets.push(result.index);
    return offsets;
  }, [find, value]);
  const offset = matches[match];

  useEffect(() => {
    const box = pane.current;
    if (!box || !value.length) return;
    const hit = offset === undefined ? undefined : highlight.current?.getClientRects()[0];
    if (!hit) {
      box.scrollTo(0, 0);
      return;
    }

    // Scroll just the code pane so the keyboard and search controls stay in place.
    const bounds = box.getBoundingClientRect();
    if (hit.top < bounds.top || hit.bottom > bounds.top + box.clientHeight) {
      box.scrollTop += hit.top - bounds.top - box.clientHeight / 3;
    }
    if (!wrap && (hit.left < bounds.left || hit.right > bounds.left + box.clientWidth)) {
      box.scrollLeft += hit.left - bounds.left - 20;
    }
  }, [offset, wrap, value]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback("Copied");
    } catch {
      const range = document.createRange();
      if (pane.current) range.selectNodeContents(pane.current);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      setFeedback("Text selected. Use your device’s copy command.");
    }
  }

  function move(step: number) {
    if (matches.length) setMatch((match + step + matches.length) % matches.length);
  }

  return (
    <section id="payload" tabIndex={-1} className="inspector" aria-label="Payload inspector">
      <div className="event-row">
        <h2>Payload</h2>
        <span>{bytes.toLocaleString()} bytes</span>
        <button type="button" onClick={copy}>Copy JSON</button>
      </div>
      {redacted && <p>Credential fields masked in both views and copies.</p>}
      {!formatted && <p>Showing the original layout for this large or deeply nested payload.</p>}
      <div className="event-row modes">
        {formatted && ["Formatted", redacted ? "Raw" : "Original"].map((name, i) => (
          <button type="button" key={name} aria-pressed={original === Boolean(i)}
            onClick={() => { setOriginal(Boolean(i)); setMatch(0); setFeedback(""); }}>{name}</button>
        ))}
        <label><input type="checkbox" checked={wrap} onChange={e => setWrap(e.target.checked)} /> Wrap lines</label>
      </div>
      <p className="find-help" id="find-help">Enter finds the next match. Shift + Enter goes back.</p>
      <div className="event-row find">
        <input ref={search} type="search" aria-label="Find in payload" aria-describedby="find-help" placeholder="Find in payload" maxLength={512} value={find}
          onChange={e => { setFind(e.target.value); setMatch(0); }}
          onKeyDown={e => {
            if (e.key === "Enter") move(e.shiftKey ? -1 : 1);
          }} />
        <span role="status">{find && (matches.length ? `${match + 1} of ${matches.length}` : "No matches")}</span>
        <button type="button" aria-label="Previous match" disabled={matches.length < 2} onClick={() => move(-1)}>↑</button>
        <button type="button" aria-label="Next match" disabled={matches.length < 2} onClick={() => move(1)}>↓</button>
      </div>
      {feedback && <p role="status">{feedback}</p>}
      <pre ref={pane} aria-describedby="find-help" className={wrap ? "wrapped" : ""}
        onKeyDown={e => {
          if (e.key === "Escape") search.current?.focus();
        }}><code>{offset === undefined ? value : (
        <>{value.slice(0, offset)}<mark ref={highlight}>{value.slice(offset, offset + find.length)}</mark>{value.slice(offset + find.length)}</>
      )}</code></pre>
    </section>
  );
});

export function EventDetail({ path, reset }: { path: string; reset: () => void }) {
  const [id, from, generation, attempt, run] = path.split("/");
  const anchor = attempt ? `attempt-${from}-${generation}-${attempt}` : "";
  const { data, failed, missing, now, retrying, reload } = useLiveView(`/api/demo/events/${encodeURIComponent(id)}`, reset, eventDelay);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const receipt = data?.receiptId;
  useEffect(() => {
    if (!receipt || !anchor) return;
    const row = document.getElementById(anchor);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "center" });
  }, [receipt, anchor]);

  function showPayload() {
    const inspector = document.getElementById("payload");
    inspector?.querySelector<HTMLInputElement>("input[type=search]")?.focus({ preventScroll: true });
    inspector?.scrollIntoView({ block: "start" });
  }
  const lab = from === "lab";
  return (
    <section className="inbox event-detail">
      <div className="event-row">
        {run ? <a href={`#reports/${run}`}>← Back to recovery report</a> :
          <a href={lab ? "#lab" : "#inbox"}>← Back to {lab ? "demo lab" : "inbox"}</a>}
        <button type="button" onClick={reload} aria-disabled={retrying}>{retrying ? "Refreshing…" : "Refresh"}</button>
      </div>
      <h1 tabIndex={-1} ref={heading}>{data?.orderId ?? data?.eventId ?? "Event detail"}</h1>
      {missing ? <p role="alert">This event is unavailable in this demo.</p> :
        failed ? <p role="alert">Could not refresh this event. {data && "Showing the last successful refresh."}{" "}{failed}</p> :
        !data && <p role="status">Loading event…</p>}
      {data && (
        <>
          <p className="receipt-line">
            {data.source} · Stored <Timestamp at={data.receivedAt} />
            {data.orderId && data.eventId.length <= 64 && <> · <code>{data.eventId}</code></>}
          </p>
          {data.orderId && data.eventId.length > 64 && (
            <details className="long-id">
              <summary>Full event ID</summary>
              <code>{data.eventId}</code>
            </details>
          )}
          <FulfillmentProof event={data} />
          <div className="event-grid">
            <div>
              <div className="event-row">
                <h2>Delivery history</h2>
                <button className="jump" type="button" onClick={showPayload}>Payload ↓</button>
              </div>
              {data.destinations.length === 0 && <p>No destinations received this event.</p>}
              {data.destinations.toSorted((a, b) => Number(b.receiver === from) - Number(a.receiver === from)).map(route => <History key={route.receiver} route={route} now={now} event={data} reset={reset} reload={reload} />)}
            </div>
            <div>
              <Payload body={data.payload} bytes={data.bytes} redacted={data.redacted} />
              <h2>Request details</h2>
              <dl>
                <dt>Receipt ID</dt><dd>{data.receiptId}</dd>
                <dt>X-Event-Id</dt><dd>{data.eventId}</dd>
                {Object.entries(data.headers).map(([name, value]) =>
                  <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
              </dl>
            </div>
          </div>
        </>
      )}
    </section>
  );
}
