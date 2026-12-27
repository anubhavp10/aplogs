import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type Delivery, responseLabel } from "./inbox-data.ts";
import { labels, modeLabels, type Mode, type Receiver } from "./receiver-controls.tsx";

interface Failure extends Pick<Delivery, "id" | "orderId" | "eventId" | "status" | "error" | "outcome"> {
  uncertain: boolean;
  failedAt: string;
}

export interface Preview {
  id: string;
  receiver: Receiver;
  total: number;
  items: Failure[];
  expiresAt: string;
  mode: Mode;
}

interface Props {
  receiver: Receiver;
  available: boolean;
  close: () => void;
  reset: () => void;
}

function count(n: number) {
  return `${n} ${n === 1 ? "delivery" : "deliveries"}`;
}

const headers = { "X-Aplogs-Demo": "1", "Content-Type": "application/json" };

export function BulkRecovery({ receiver, available, close, reset }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<Preview>();
  const [error, setError] = useState("");
  const loading = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  const refresh = useCallback(() => {
    loading.current?.abort();
    setPreview(undefined);
    setError("");
    const controller = new AbortController();
    loading.current = controller;
    async function load() {
      try {
        const res = await fetch(`/api/demo/recovery/preview?receiver=${receiver}`, {
          method: "POST", headers, redirect: "error",
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
        });
        if (res.status === 401) return reset();
        if (!res.ok) throw new Error();
        const data: Preview = await res.json();
        if (!controller.signal.aborted) setPreview(data);
      } catch {
        if (!controller.signal.aborted) setError("Could not load failed deliveries. Check your connection and try again.");
      }
    }
    load();
  }, [receiver, reset]);

  useEffect(() => {
    refresh();
    return () => loading.current?.abort();
  }, [refresh]);

  return (
    <dialog ref={dialog} className="bulk" aria-label={`Recovery for ${labels[receiver]}`}
      onCancel={e => { e.preventDefault(); close(); }}>
      {preview?.items.length ? (
        <Selection preview={preview} close={close} refresh={refresh} reset={reset} available={available} />
      ) : (
        <div className="bulk-message">
          <h2>{labels[receiver]} recovery</h2>
          {error ? <p role="alert">{error}</p> : <p role="status">{preview ? "No stopped deliveries remain." : "Loading stopped deliveries…"}</p>}
          <div className="bulk-actions">
            <button type="button" onClick={close}>Close</button>
            {error && <button type="button" onClick={refresh}>Retry preview</button>}
          </div>
        </div>
      )}
    </dialog>
  );
}

function Selection({ preview, close, reset, refresh, available }: Omit<Props, "receiver"> & {
  preview: Preview;
  refresh: () => void;
}) {
  const { receiver, items } = preview;
  const name = labels[receiver];
  const [selected, setSelected] = useState(() => new Set(items.map(item => item.id)));
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [outdated, setOutdated] = useState(false);
  const [result, setResult] = useState<{ runId: string; queued: number; skippedIds: string[] }>();
  const submitting = useRef(false);
  const [verified, setVerified] = useState(false);
  const panel = useRef<HTMLHeadingElement>(null);

  useLayoutEffect(() => {
    panel.current?.focus();
  }, []);
  const chosen = items.filter(item => selected.has(item.id));
  const orders = new Set(chosen.flatMap(item => item.orderId === null ? [] : [item.orderId])).size;
  const missing = chosen.filter(item => item.orderId === null).length;
  const unknown = chosen.filter(item => item.uncertain).length;
  const scope = `${count(chosen.length)} to ${name}`;

  async function confirm() {
    if (submitting.current || !verified || !selected.size) return;
    submitting.current = true;
    setBusy(true);
    setProblem("");
    try {
      const res = await fetch(`/api/demo/recovery/confirm?receiver=${receiver}`, {
        method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(12000),
        body: JSON.stringify({ id: preview.id, count: chosen.length, ids: chosen.map(item => item.id) }),
      });
      if (res.status === 401) return reset();
      if ([404, 409, 410].includes(res.status)) {
        const detail = await res.json();
        if (detail.error === "stale") setProblem("All selected deliveries changed. Nothing was queued.");
        else if (res.status === 410) setProblem("This preview expired. Review the latest failures before retrying.");
        else setProblem("This selection is out of date. Review a new preview before retrying.");
        setOutdated(true);
        return;
      }
      if (res.status !== 202) throw new Error();
      setResult(await res.json());
    } catch {
      setProblem("Could not verify the result. Retry this same confirmation to check it safely.");
      submitting.current = false;
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    const skipped = new Set(result.skippedIds);
    return (
      <div className="bulk-message" role="status">
        <h2>{count(result.queued)} queued for {name}</h2>
        {skipped.size > 0 && (
          <>
            <p>{count(skipped.size)} skipped because the delivery changed after preview.</p>
            <ul className="bulk-skipped">
              {chosen.filter(row => skipped.has(row.id)).map(row =>
                <li key={row.id}>{row.orderId ?? "No order ID"} · <code>{row.eventId}</code></li>)}
            </ul>
          </>
        )}
        <p><a href={`#reports/${result.runId}`} onClick={close}>View recovery report →</a></p>
        <div className="bulk-actions"><button className="primary" type="button" onClick={close}>Back to inbox</button></div>
      </div>
    );
  }

  return (
    <>
      <header>
        <h2 tabIndex={-1} ref={panel}>{review ? `Retry ${scope}?` : `Review ${name} failures`}</h2>
        <p>{review ? "Only the selected failures go to this receiver. We’ll skip any that changed after preview." :
          `Select deliveries where automatic retries stopped. This preview expires at ${new Date(preview.expiresAt).toLocaleTimeString()}.`}</p>
        {preview.total > items.length && <p>Showing the latest {items.length} of {preview.total} stopped deliveries.</p>}
        <p className="impact" aria-live="polite">
          {selected.size} selected
          {orders > 0 && ` · ${orders} ${orders === 1 ? "order ID" : "distinct order IDs"} at risk`}
          {missing > 0 && ` · ${count(missing)} without an order ID`}
        </p>
        {preview.mode !== "healthy" && (
          <p className="risk">{name} was set to {modeLabels[preview.mode]} at preview. Check the receiver before retrying.</p>
        )}
        {unknown > 0 && (
          <p className="risk">{count(unknown)} with an unknown outcome. Check for prior processing to avoid duplicate work.</p>
        )}
        {!available && <p className="risk">Worker unavailable. Queued deliveries will wait for a worker.</p>}
      </header>
      <div className="bulk-scroll">
        {!review && (
          <div className="bulk-line bulk-all">
            <label><input type="checkbox" ref={input => {
                if (input) input.indeterminate = selected.size > 0 && selected.size < items.length;
              }} checked={selected.size === items.length}
              onChange={e => setSelected(new Set(e.target.checked ? items.map(row => row.id) : []))} />
              Select all {items.length}</label>
            {unknown > 0 && <button type="button" onClick={() => setSelected(new Set(chosen.filter(row => !row.uncertain).map(row => row.id)))}>
              Exclude unknown outcomes
            </button>}
          </div>
        )}
        <ul key={review ? "review" : "select"} aria-label={`Stopped deliveries to ${name}`}>
          {(review ? chosen : items).map(row => (
            <li key={row.id}>
              <label className="bulk-line" htmlFor={`recover-${row.id}`}>
                <input hidden={review} disabled={review} id={`recover-${row.id}`} type="checkbox" aria-label={`Select ${row.eventId}`} checked={selected.has(row.id)}
                  onChange={e => {
                    const next = new Set(selected);
                    if (e.target.checked) next.add(row.id);
                    else next.delete(row.id);
                    setSelected(next);
                  }} />
                <span className="bulk-identity">
                  <strong>{row.orderId ?? "No order ID"}</strong>
                  <code>{row.eventId}</code>
                </span>
                <span className="bulk-response">
                  {responseLabel({ ...row, state: "failed" })}
                  {row.uncertain && <strong>Outcome unknown</strong>}
                  <time dateTime={row.failedAt}>{new Date(row.failedAt).toLocaleString()}</time>
                </span>
              </label>
            </li>
          ))}
        </ul>
      </div>
      <footer>
        {review && !outdated && (
          <label className="scope-check">
            <input type="checkbox" checked={verified} disabled={busy || !!problem} onChange={e => setVerified(e.target.checked)} />
            I reviewed the selected deliveries and checked {name}.
          </label>
        )}
        {problem && <p role="alert">{problem}</p>}
        <div className="bulk-actions">
          <button type="button" disabled={busy} onClick={close}>Cancel</button>
          {outdated ? <button type="button" className="primary" onClick={refresh}>New preview</button> : (
            <>
              {review && !problem && <button type="button" disabled={busy} onClick={() => { setReview(false); setVerified(false); panel.current?.focus(); }}>Edit selection</button>}
              {review ? (
                <button type="button" className="primary" disabled={busy || !verified} onClick={confirm}>
                  {busy ? "Queuing…" : problem ? "Retry confirmation" : `Retry ${scope}`}
                </button>
              ) : (
                <button type="button" className="primary" disabled={!selected.size} onClick={() => {
                  setReview(true);
                  panel.current?.focus();
                }}>Review {count(selected.size)}</button>
              )}
            </>
          )}
        </div>
      </footer>
    </>
  );
}
