"use client";

import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons.tsx";
import { EventControls } from "./demo-lab.tsx";
import { PageJump } from "./page-jump.tsx";
import {
  type Delivery, type Destination, interval, nextAction, pageSize, responseLabel, retryTime, type Snapshot, states,
} from "./inbox-data.ts";
import { labels } from "./receiver-controls.tsx";

import { BulkRecovery } from "./bulk-recovery.tsx";
import { Reports } from "./reports.tsx";
import { EventDetail } from "./event-detail.tsx";
import { useLiveView } from "./use-live-view.ts";

function inboxDelay(snapshot: Snapshot) {
  return snapshot.destinations.some(d => d.retrying || d.pending || d.inFlight) ? 1500 : 5000;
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
  review: () => void;
  now: number;
  available: boolean;
  select: (state: string) => void;
}

function ReceiverLine({ dest, now, available, select, review }: ReceiverLineProps) {
  const name = labels[dest.receiver];
  const busy = dest.pending + dest.inFlight;
  const tone = dest.failed ? "failed" : dest.retrying ? "retrying" : busy ? "pending"
    : dest.total ? "acknowledged" : "idle";
  const title = dest.failed ? `${dest.failed} stopped` : dest.retrying ? `${dest.retrying} retrying`
    : busy ? `${busy} ${available ? "in progress" : "waiting"}`
    : dest.total ? `${dest.acknowledged} acknowledged` : "No deliveries";
  return (
    <div className={`destination ${tone}`}>
      <span className="signal" aria-hidden="true">{dest.failed ? "!" : dest.retrying ? "↻" : busy ? "…" : dest.total ? "✓" : <Icon name="signal" size={15} />}</span>
      <div>
        <h3><Icon name={dest.receiver === "fulfillment" ? "box" : "log"} />{name}</h3>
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
        ? <div className="receiver-actions">
            <a href={`#${dest.receiver}`} aria-label={`Check ${name} receiver`}>Check receiver</a>
            {dest.failed > 0 && (
              <button type="button" className="primary" onClick={review}
                aria-label={`Review ${dest.failed} failed ${dest.failed === 1 ? "delivery" : "deliveries"} to ${name}`}>Review {dest.failed} failed</button>
            )}
          </div>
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
        <a href={`#event/${item.receiptId}/${item.receiver}`} aria-label={`View ${item.orderId ?? item.eventId} · ${labels[item.receiver]}`}>{item.orderId ?? item.eventId}</a>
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
            <a className="review-recovery" href={`#event/${item.receiptId}/${item.receiver}`}>Review recovery</a>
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

export function Inbox({ sourceId, reset, eventPath, reports }: { sourceId: string; reset: () => void; eventPath: string; reports: string }) {
  const [filters, setFilters] = useState(defaults);
  const [input, setInput] = useState("");
  const [review, setReview] = useState<Destination["receiver"]>();
  const { receiver, state, page, q } = filters;
  const params = new URLSearchParams({ page: String(page) });
  if (receiver) params.set("receiver", receiver);
  if (state) params.set("state", state);
  if (q) params.set("q", q);
  const query = eventPath || reports ? "" : `/api/demo/inbox?${params}`;
  const { data, now, failed, retrying, reload } = useLiveView(query, reset, inboxDelay);
  const updating = data?.query !== query;
  const heading = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const lastEvent = useRef("");
  const results = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (eventPath) {
      lastEvent.current = eventPath;
      return;
    }
    if (!lastEvent.current || reports || updating) return;
    const href = `#event/${lastEvent.current}`;
    const link = Array.from(results.current?.querySelectorAll("a") ?? []).find(a => a.hash === href);
    lastEvent.current = "";
    (link ?? heading.current)?.focus();
  }, [eventPath, reports, updating]);

  function changePage(next: number) {
    setFilters(old => ({ ...old, page: next }));
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "start" });
  }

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
    search.current?.focus();
    setInput("");
    setFilters(defaults);
  }

  if (reports) return <Reports key={reports} run={reports.split("/")[1]} reset={reset} />;
  if (eventPath) return <EventDetail key={eventPath} path={eventPath} reset={reset} />;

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
        <h1 tabIndex={-1}>Incident inbox</h1>
        <div className="tools">
          <div className={available ? "worker" : "worker warning"}>
            <strong>{failed ? "Status unavailable" : data ? health : "Checking worker…"}</strong>
            {heartbeat && <span>Last check-in {interval(now - Date.parse(heartbeat))} ago</span>}
          </div>
          <button type="button" onClick={reload} aria-disabled={retrying}><Icon name="refresh" size={16} />{retrying ? "Refreshing…" : "Refresh"}</button>
        </div>
      </div>
      {review && <BulkRecovery receiver={review} available={available} reset={reset} close={() => {
        setReview(undefined);
        reload();
      }} />}
      {failed && <p role="alert">Could not refresh the inbox. {!updating && data && `Showing results from ${localTime(data.now)}. `}{failed}</p>}
      {!failed && !data && <div className="initial-load" role="status">
        <strong>Loading deliveries…</strong>
        <div aria-hidden="true" />
      </div>}
      {data && (
        <>
          {!failed && !available && (
            <p role="alert">{heartbeat ? "The worker missed three check-ins." : "No worker check-in yet."}
              {" "}Deliveries may be delayed. <a href="/api/ready">Check worker status</a> before sending again.</p>
          )}
          <div className="routing">
            <h2>Destinations</h2>
            {data.destinations.map(dest => (
              <ReceiverLine key={dest.receiver} dest={dest} now={now} available={available} review={() => setReview(dest.receiver)} select={state => {
                setInput("");
                heading.current?.focus({ preventScroll: true });
                heading.current?.scrollIntoView({ block: "nearest" });
                filter({ receiver: dest.receiver, state, q: "" });
              }} />
            ))}
          </div>
          {empty ? (
            <div className="no-events first-send">
              <div className="empty-graphic" aria-hidden="true" />
              <h2>No deliveries yet</h2>
              <p>Send one event to both receivers, or simulate an outage in the <a href="#lab">demo lab</a>.</p>
              <EventControls sourceId={sourceId} onSent={reload} />
            </div>
          ) : (
            <>
              <div className="tools filters">
                <h2 ref={heading} tabIndex={-1}>Deliveries</h2>
                <input ref={search} type="search" aria-label="Search by order or event ID" placeholder="Order or event ID"
                  maxLength={255} value={input} onChange={e => setInput(e.target.value)} />
                <select aria-label="Destination" value={receiver} onChange={e => filter({ receiver: e.target.value })}>
                  <option value="">All destinations</option>
                  {data.destinations.map(dest => <option key={dest.receiver} value={dest.receiver}>{labels[dest.receiver]}</option>)}
                </select>
                <select aria-label="Delivery state" value={state} onChange={e => filter({ state: e.target.value })}>
                  <option value="">All states</option>
                  {Object.entries(states).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                {(receiver || state || input) && <button type="button" className="clear-filters" onClick={clear}>Clear</button>}
              </div>
              <PageJump page={page} total={total} label="Deliveries"
                move={next => setFilters(old => ({ ...old, page: next }))} />
              {updating ? (
                <p role="status">{failed ? "The requested results are unavailable." : "Updating deliveries…"}</p>
              ) : data.deliveries.length ? (
                <div className="delivery-list" ref={results}>
                  <div className="delivery columns" aria-hidden="true">
                    <span>Order / Event</span><span>Destination</span><span>State</span><span>Last response</span><span>Next step</span>
                  </div>
                  <ul>{data.deliveries.map(item => <DeliveryRow key={item.id} item={item} now={now} available={available} />)}</ul>
                </div>
              ) : (
                <div className="no-events" role="status">
                  <h3>No matching deliveries</h3>
                  <p>Try a different ID or clear the filters.</p>
                  <button type="button" onClick={clear}>Show all deliveries</button>
                </div>
              )}
              <div className="pages" hidden={updating || total === 0}>
                <span role={total <= pageSize ? "status" : undefined}>{total && last > first ? `${first + 1}–${last} of ${total}` : `${total} deliveries`}</span>
                <button type="button" disabled={page === 1} onClick={() => changePage(page - 1)}>Previous</button>
                <button type="button" disabled={last >= total} onClick={() => changePage(page + 1)}>Next</button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
