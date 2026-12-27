import { PageJump } from "./page-jump.tsx";
import { useEffect, useRef, useState } from "react";
import { type Delivery, pageSize, responseLabel, retryTime, type Snapshot, states } from "./inbox-data.ts";
import { labels, type Receiver } from "./receiver-controls.tsx";
import { useLiveView } from "./use-live-view.ts";

interface Report {
  runId: string;
  receiver: Receiver;
  bulk: boolean;
  createdAt: string;
  finishedAt: string | null;
  selected: number;
  queued: number;
  acknowledged: number;
  failed: number;
  orders: number;
  withoutOrder: number;
}

type Attempt = Pick<Delivery, "status" | "outcome" | "error" | "durationMs"> & { number: number; startedAt: string };

interface Item extends Pick<Delivery, "id" | "orderId" | "receiptId" | "eventId" | "nextAttemptAt"> {
  state: Delivery["state"] | "skipped";
  generation: number | null;
  finishedAt: string | null;
  uncertain: boolean;
  previous: (Pick<Attempt, "number" | "outcome" | "status" | "error"> & { generation: number }) | null;
  attempts: Attempt[];
}

export interface ReportView extends Pick<Snapshot, "now" | "worker" | "total"> {
  reports: Report[];
  items?: Item[];
}

function refreshDelay(view: ReportView) {
  if (view.reports.some(run => !run.finishedAt)) return 1500;
  return view.items ? null : 5000;
}

function when(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

function impact(run: Report) {
  const orders = run.orders ? `${run.orders} distinct order ${run.orders === 1 ? "ID" : "IDs"}` : "";
  const missing = run.withoutOrder ? `${run.withoutOrder} ${run.withoutOrder === 1 ? "delivery" : "deliveries"} without an order ID` : "";
  return [orders, missing].filter(Boolean).join(" and ");
}

function Progress({ run }: { run: Report }) {
  const done = run.acknowledged + run.failed;
  return (
    <div className="run-progress">
      <strong>{done} of {run.queued} finished</strong>
      <progress aria-label="Finished deliveries" value={done} max={run.queued} />
      <span>{run.acknowledged} acknowledged · {run.failed} stopped · {run.queued - done} in progress</span>
    </div>
  );
}

function Index({ data, page, move }: { data: ReportView; page: number; move: (page: number) => void }) {
  if (!data.total) return (
    <div className="no-events">
      <h2>No recoveries yet</h2>
      <p>Confirm a retry from a stopped delivery or a destination in the inbox to start a report.</p>
      <a href="#inbox">Open inbox</a>
    </div>
  );
  return (
    <>
      <PageJump page={page} total={data.total} label="Reports" move={move} />
      <ul className="run-list">
        {data.reports.map(run => (
          <li key={run.runId}>
            <div>
              <a href={`#reports/${run.runId}`}>{labels[run.receiver]} · {when(run.createdAt)}</a>
              <p>{run.bulk ? "Bulk" : "Single delivery"} · {run.queued} queued · {run.selected - run.queued} skipped</p>
              <p>Potential impact · {impact(run)}</p>
            </div>
            <Progress run={run} />
          </li>
        ))}
      </ul>
      {data.total > pageSize && (
        <div className="pages">
          <span>Page {page} of {Math.ceil(data.total / pageSize)}</span>
          <button type="button" disabled={page === 1} onClick={() => move(page - 1)}>Previous</button>
          <button type="button" disabled={page * pageSize >= data.total} onClick={() => move(page + 1)}>Next</button>
        </div>
      )}
    </>
  );
}

const filters = ["All", "In progress", "Acknowledged", "Failed", "Unknown", "Skipped"] as const;
type Filter = typeof filters[number];

function category(row: Item): Filter {
  if (row.state === "skipped") return "Skipped";
  if (row.state === "acknowledged") return "Acknowledged";
  if (row.state === "failed") return row.uncertain ? "Unknown" : "Failed";
  return "In progress";
}

function Evidence({ item, run, now }: { item: Item; run: Report; now: number }) {
  const { state, attempts, generation, nextAttemptAt, previous } = item;
  const path = `#event/${item.receiptId}/${run.receiver}`;
  const label = state === "skipped" ? "Skipped" : state === "failed" ? category(item) : states[state];
  return (
    <li>
      <div className="run-order">
        <strong>{item.orderId ?? "No order ID"}</strong>
        <code>{item.eventId}</code>
      </div>
      <div className={`run-outcome ${state}`}>
        <strong>{label}</strong>
        {state === "skipped" && <span>Changed before confirmation</span>}
        {state === "retrying" && nextAttemptAt && <time dateTime={nextAttemptAt} title={when(nextAttemptAt)}>{retryTime(nextAttemptAt, now)}</time>}
        {item.finishedAt && <time dateTime={item.finishedAt}>{when(item.finishedAt)}</time>}
        {item.uncertain && state !== "failed" && <span>Earlier outcome unknown</span>}
      </div>
      <div className="attempt-links">
        {previous && (
          <a className="prior-attempt" href={`${path}/${previous.generation}/${previous.number}/${run.runId}`}>
            Before retry · {responseLabel({ ...previous, state: "failed" })}
          </a>
        )}
        {attempts.map(a => {
          const label = responseLabel({ ...a, state: "in_flight" });
          return (
            <a key={a.number} href={`${path}/${generation}/${a.number}/${run.runId}`}
              title={`${when(a.startedAt)} · ${a.durationMs === null ? label : `${a.durationMs} ms`}`}>
              Attempt {a.number} · {label}
            </a>
          );
        })}
        {!attempts.length && (state === "skipped" ? "Outside this run" : "Waiting for worker")}
      </div>
    </li>
  );
}

function Detail({ data, now }: { data: ReportView; now: number }) {
  const run = data.reports[0];
  const items = data.items ?? [];
  const [filter, setFilter] = useState<Filter>("All");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const heading = useRef<HTMLHeadingElement>(null);

  function changePage(next: number) {
    setPage(next);
    heading.current?.focus({ preventScroll: true });
    heading.current?.scrollIntoView({ block: "start" });
  }
  const term = search.trim().toLowerCase();
  const matches = items.filter(row => row.eventId.toLowerCase().includes(term) || row.orderId?.toLowerCase().includes(term));
  const filtered = matches.filter(row => filter === "All" || category(row) === filter);
  const current = Math.min(page, Math.max(1, Math.ceil(filtered.length / pageSize)));
  const start = (current - 1) * pageSize;
  const skipped = run.selected - run.queued;
  const unknown = items.filter(row => row.uncertain).length;

  return (
    <>
      <div className="run-header">
        <div>
          <p>{run.bulk ? "Bulk recovery" : "Single delivery recovery"} · Started <time dateTime={run.createdAt}>{when(run.createdAt)}</time></p>
          <p>{run.selected} selected · {run.queued} queued for {labels[run.receiver]} · {skipped} skipped</p>
          <h2>Potential impact</h2>
          <p>{impact(run)} across queued deliveries</p>
        </div>
        <Progress run={run} />
      </div>
      <p className="report-note" role="status">
        {run.finishedAt ? `Finished ${when(run.finishedAt)}.` : "Updating automatically."}
        {" "}HTTP 2xx confirms receipt. Verify order processing separately.
      </p>
      {!run.finishedAt && data.worker !== "ok" && <p role="alert">Worker check-in overdue. Recovery may be delayed.</p>}
      {unknown > 0 && <p className="run-risk">{unknown} {unknown === 1 ? "delivery has" : "deliveries have"} an attempt with an unknown outcome. Check for duplicate work.</p>}
      <div className="report-filters">
        <h2 ref={heading} tabIndex={-1}>Selected deliveries</h2>
        <input type="search" placeholder="Order or event ID" aria-label="Find in this report"
          value={search} onChange={e => { setPage(1); setSearch(e.target.value); }} />
        <select aria-label="Recovery outcome" value={filter}
          onChange={e => { setFilter(e.target.value as Filter); setPage(1); }}>
          {filters.map(option => (
            <option key={option} value={option}>{option} ({option === "All" ? matches.length : matches.filter(row => category(row) === option).length})</option>
          ))}
        </select>
      </div>
      {filtered.length ? (
        <>
          <PageJump page={current} total={filtered.length} label="Selected" move={setPage} />
          <ul className="run-lines">
            {filtered.slice(start, start + pageSize).map(row => <Evidence item={row} run={run} now={now} key={row.id} />)}
          </ul>
          <div className="pages">
            <span role="status">{start + 1}–{Math.min(start + pageSize, filtered.length)} of {filtered.length} selected</span>
            <button type="button" disabled={current === 1} onClick={() => changePage(current - 1)}>Previous</button>
            <button type="button" disabled={start + pageSize >= filtered.length} onClick={() => changePage(current + 1)}>Next</button>
          </div>
        </>
      ) : (
        <div className="no-events">
          <p>No deliveries match these filters.</p>
          <button type="button" onClick={() => { setFilter("All"); setSearch(""); changePage(1); }}>Show all selected</button>
        </div>
      )}
    </>
  );
}

export function Reports({ run, reset }: { run?: string; reset: () => void }) {
  const [page, setPage] = useState(1);
  const endpoint = run ? `/api/demo/reports?run=${encodeURIComponent(run)}` : `/api/demo/reports?page=${page}`;
  const { data, now, failed, missing, retrying, reload } = useLiveView(endpoint, reset, refreshDelay);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  const current = data?.query === endpoint ? data : undefined;
  return (
    <section className="inbox reports" aria-label="Recovery reports">
      {run && (
        <div className="report-actions">
          <a href="#reports">← All reports</a>
          <button type="button" onClick={reload} aria-disabled={retrying}>{retrying ? "Refreshing…" : "Refresh"}</button>
        </div>
      )}
      <div className="title-row">
        <h1 tabIndex={-1} ref={heading}>{run && current ? `${labels[current.reports[0].receiver]} recovery` : "Recovery reports"}</h1>
        {!run && <button type="button" onClick={reload} aria-disabled={retrying}>{retrying ? "Refreshing…" : "Refresh"}</button>}
      </div>
      {missing ? <p role="alert">This report is unavailable in this demo.</p> :
        failed ? <p role="alert">Could not refresh reports. {current && "Showing the last successful refresh."}{" "}{failed}</p> :
        !current && <p role="status">Loading recovery reports…</p>}
      {current && (run ? <Detail data={current} now={now} /> : <Index data={current} page={page} move={next => {
        setPage(next);
        heading.current?.focus();
      }} />)}
    </section>
  );
}
