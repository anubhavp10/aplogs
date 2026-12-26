"use client";

import { useEffect, useRef, useState } from "react";
import {
  type Delivery, type Destination, interval, nextAction, pageSize, responseLabel, retryTime, type Snapshot, states,
} from "./inbox-data.ts";
import { labels } from "./receiver-controls.tsx";

function useInbox(query: string, reset: () => void) {
  const [data, setData] = useState<Snapshot & { query: string }>();
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});
  const [now, setNow] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let tick: ReturnType<typeof setInterval>;
    let loading = false;
    async function load() {
      if (loading || document.hidden) return;
      loading = true;
      clearTimeout(timer);
      let delay = 5000;
      try {
        const result = await fetch(`/api/demo/inbox?${query}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        if (result.status === 401) return reset();
        if (!result.ok) throw new Error();
        const snapshot: Snapshot = await result.json();
        if (controller.signal.aborted) return;
        const time = Date.parse(snapshot.now);
        const start = performance.now();
        clearInterval(tick);
        setNow(time);
        tick = setInterval(() => setNow(time + performance.now() - start), 1000);
        setData({ ...snapshot, query });
        setFailed(false);
        if (snapshot.destinations.some(d => d.retrying || d.pending || d.inFlight)) delay = 1500;
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        loading = false;
        if (!controller.signal.aborted) timer = setTimeout(load, delay);
      }
    }
    refresh.current = load;
    load();
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(tick);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [query, reset]);

  return { data, now, failed, reload: () => refresh.current() };
}

function impact(dest: Destination) {
  const { orders, withoutOrder } = dest;
  if (!orders && !withoutOrder) return null;
  const known = orders ? `${orders} ${orders === 1 ? "order" : "orders"}` : "";
  const missing = withoutOrder ? `${withoutOrder} ${withoutOrder === 1 ? "delivery" : "deliveries"} without order IDs` : "";
  return `${[known, missing].filter(Boolean).join(" and ")} potentially affected`;
}

interface ReceiverLineProps {
  dest: Destination;
  now: number;
  available: boolean;
  select: (state: string) => void;
}

function ReceiverLine({ dest, now, available, select }: ReceiverLineProps) {
  const name = labels[dest.receiver];
  const busy = dest.pending + dest.inFlight;
  const tone = dest.failed ? "failed" : dest.retrying ? "retrying" : busy ? "pending"
    : dest.total ? "acknowledged" : "idle";
  const title = dest.failed ? `${dest.failed} stopped` : dest.retrying ? `${dest.retrying} retrying`
    : busy ? `${busy} ${available ? "in progress" : "waiting"}`
    : dest.total ? `${dest.acknowledged} acknowledged` : "No deliveries";
  return (
    <div className={`destination ${tone}`}>
      <span className="signal" aria-hidden="true">{dest.failed ? "!" : dest.retrying ? "↻" : busy ? "…" : dest.total ? "✓" : "·"}</span>
      <div>
        <h3>{name}</h3>
        <span>{impact(dest) ?? (dest.total ? `${dest.acknowledged} of ${dest.total} acknowledged` : "Waiting for an event")}</span>
      </div>
      <div>
        <button type="button" className="drill" onClick={() => select(dest.failed ? "failed" : dest.retrying ? "retrying" : "")} disabled={!dest.total}
          aria-label={`Filter ${name} · ${title}`}>{title}</button>
        {dest.failed > 0 && dest.retrying > 0 && (
          <div><button type="button" className="drill retrying" onClick={() => select("retrying")}
            aria-label={`Filter ${name} retries`}>{dest.retrying} retrying</button></div>
        )}
        {dest.nextRetry && <span>{retryTime(dest.nextRetry, now)}</span>}
      </div>
      {dest.failed || dest.retrying
        ? <a href={`#${dest.receiver}`} aria-label={`Check ${name} receiver`}>Check receiver</a>
        : <span className="quiet">{busy ? (available ? "Processing" : "Waiting for worker") :
          dest.total ? "No action needed" : "No action yet"}</span>}
    </div>
  );
}

function localTime(at: string) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function DeliveryRow({ item, now, available }: { item: Delivery; now: number; available: boolean }) {
  const due = item.state === "retrying" ? item.nextAttemptAt : null;
  const action = nextAction(item, now, available);
  return (
    <li className={`delivery ${item.state}`}>
      <div className="identity">
        <strong>{item.orderId ?? item.eventId}</strong>
        <span>{item.orderId ? item.eventId : "No order ID"}</span>
      </div>
      <div>
        <strong>{labels[item.receiver]}</strong>
        {item.otherReceiver && item.otherState && <span>{labels[item.otherReceiver]} · {states[item.otherState]}</span>}
      </div>
      <div>
        <strong className="state">{states[item.state]}</strong>
        <span>{item.attempt ? `Attempt ${item.attempt}` : "Not attempted"}</span>
      </div>
      <div>
        <strong>{responseLabel(item)}</strong>
        <span>{item.outcome === "unknown" ? "Outcome unknown" :
          item.durationMs !== null ? `${item.durationMs} ms` : `Received ${localTime(item.receivedAt)}`}</span>
      </div>
      <div>
        {item.state === "failed" ? (
          <>
            <strong>{action}</strong>
            <span>Automatic retries stopped</span>
          </>
        ) : (
          <>
            <strong>{action}</strong>
            {due && <span><time dateTime={due} title={new Date(due).toLocaleString()}>{localTime(due)}</time>
              {!available && " · Worker unavailable"}</span>}
            {item.state === "acknowledged" && <span>Accepted at {localTime(item.updatedAt)}</span>}
          </>
        )}
      </div>
    </li>
  );
}

const defaults = { receiver: "", state: "", q: "", page: 1 };

export function Inbox({ reset }: { reset: () => void }) {
  const [filters, setFilters] = useState(defaults);
  const [input, setInput] = useState("");
  const { receiver, state, page, q } = filters;
  const params = new URLSearchParams({ page: String(page) });
  if (receiver) params.set("receiver", receiver);
  if (state) params.set("state", state);
  if (q) params.set("q", q);
  const query = params.toString();
  const { data, now, failed, reload } = useInbox(query, reset);
  const updating = data?.query !== query;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!data || updating || page === 1 || data.deliveries.length) return;
    setFilters(old => ({ ...old, page: Math.max(1, Math.ceil(data.total / pageSize)) }));
  }, [data, updating, page]);

  useEffect(() => {
    const timeout = setTimeout(() => setFilters(old => old.q === input ? old : { ...old, q: input, page: 1 }), 250);
    return () => clearTimeout(timeout);
  }, [input]);

  function filter(change: Partial<typeof defaults>) {
    setFilters(prev => ({ ...prev, ...change, page: 1 }));
  }

  function clear() {
    setInput("");
    setFilters(defaults);
  }

  const available = data?.worker === "ok" && !failed;
  const total = data?.total ?? 0;
  const empty = data?.destinations.every(dest => dest.total === 0);
  const first = (page - 1) * pageSize;
  const last = Math.min(first + pageSize, total);
  const heartbeat = data?.heartbeat;
  const health = available ? "Worker online" : data?.worker === "stale" ? "Worker check-in overdue" : "Waiting for worker";

  return (
    <section className="inbox" aria-label="Delivery monitoring">
      <div className="title-row">
        <h1>Incident inbox</h1>
        <div className="tools">
          <div className={available ? "worker" : "worker warning"}>
            <strong>{failed ? "Status unavailable" : data ? health : "Checking worker…"}</strong>
            {heartbeat && <span>Last check-in {interval(now - Date.parse(heartbeat))} ago</span>}
          </div>
          <button type="button" onClick={reload}>Refresh</button>
        </div>
      </div>
      {failed && <p role="alert">Could not refresh the inbox. {data ? `Showing results from ${localTime(data.now)}. ` : ""}Check your connection and refresh.</p>}
      {!failed && !data && <p role="status">Loading deliveries…</p>}
      {data && (
        <>
          {!failed && !available && (
            <p role="alert">{heartbeat ? "The worker missed three check-ins." : "No worker check-in yet."}
              {" "}Deliveries may be delayed. <a href="/api/ready">Check worker status</a> before sending again.</p>
          )}
          <div className="routing">
            <h2>Destinations</h2>
            {data.destinations.map(dest => (
              <ReceiverLine key={dest.receiver} dest={dest} now={now} available={available} select={state => {
                setInput("");
                heading.current?.focus({ preventScroll: true });
                heading.current?.scrollIntoView({ block: "nearest" });
                filter({ receiver: dest.receiver, state, q: "" });
              }} />
            ))}
          </div>
          {empty ? (
            <div className="no-events">
              <h2>No deliveries yet</h2>
              <p>Send a test event to see how each receiver responds.</p>
              <a href="#lab">Open demo lab</a>
            </div>
          ) : (
            <>
              <div className="tools filters">
                <h2 ref={heading} tabIndex={-1}>Deliveries</h2>
                <input type="search" aria-label="Search by order or event ID" placeholder="Order or event ID"
                  maxLength={255} value={input} onChange={e => setInput(e.target.value)} />
                <select aria-label="Destination" value={receiver} onChange={e => filter({ receiver: e.target.value })}>
                  <option value="">All destinations</option>
                  {data.destinations.map(dest => <option key={dest.receiver} value={dest.receiver}>{labels[dest.receiver]}</option>)}
                </select>
                <select aria-label="Delivery state" value={state} onChange={e => filter({ state: e.target.value })}>
                  <option value="">All states</option>
                  {Object.entries(states).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                {(receiver || state || input) && <button type="button" onClick={clear}>Clear</button>}
              </div>
              {updating ? (
                <p role="status">{failed ? "Refresh to apply these filters." : "Updating deliveries…"}</p>
              ) : data.deliveries.length ? (
                <div className="delivery-list">
                  <div className="delivery columns" aria-hidden="true">
                    <span>Order / Event</span><span>Destination</span><span>State</span><span>Last response</span><span>Next step</span>
                  </div>
                  <ul>{data.deliveries.map(item => <DeliveryRow key={item.id} item={item} now={now} available={available} />)}</ul>
                </div>
              ) : (
                <div className="no-events">
                  <h3>No matching deliveries</h3>
                  <button type="button" onClick={clear}>Show all deliveries</button>
                </div>
              )}
              <div className="pages" hidden={updating}>
                <span role="status">{total && last > first ? `${first + 1}–${last} of ${total}` : `${total} deliveries`}</span>
                <button type="button" disabled={page === 1} onClick={() => setFilters({ ...filters, page: page - 1 })}>Previous</button>
                <button type="button" disabled={last >= total} onClick={() => setFilters({ ...filters, page: page + 1 })}>Next</button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
