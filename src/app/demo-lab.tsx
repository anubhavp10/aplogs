import { Icon } from "./icons.tsx";
import { useState } from "react";
import { requestExample, type Sample, type Submission, samples, sendSamples } from "./demo-ingress.ts";

interface Run {
  total: number;
  results: Submission[];
  elapsed?: number;
}

export function EventControls({ sourceId, onSent }: { sourceId: string; onSent?: () => void }) {
  const [run, setRun] = useState<Run>();
  const results = run?.results ?? [];
  const accepted = results.filter(r => r.receiptId);
  const unresolved = results.filter(r => !r.receiptId);
  const sending = run !== undefined && run.elapsed === undefined;
  const queued = accepted.reduce((sum, r) => sum + (r.deliveries ?? 0), 0);

  async function send(events: Sample[], previous: Submission[] = []) {
    if (sending) return;
    const start = performance.now();
    const total = previous.length + events.length;
    const completed = [...previous];
    setRun({ total, results: previous });
    await sendSamples(`/api/ingress/${sourceId}`, sourceId, events, (result) => {
      completed.push(result);
      setRun({ total, results: [...completed] });
    });
    setRun({ total, results: completed, elapsed: Math.round(performance.now() - start) });
    onSent?.();
  }

  return (
    <div className="send-events">
      {!onSent && <h2>Send test events</h2>}
      {!onSent && <p>Each event sends a separate <code>payment.succeeded</code> request with its own order ID.</p>}
      <div className="send-actions">
        <button type="button" aria-disabled={sending} onClick={() => send(samples(1))}><Icon name="plane" />Send 1 event</button>
        <button type="button" aria-disabled={sending} onClick={() => send(samples(100))}>Send 100 events</button>
      </div>
      {onSent && (
        <p role="status">
          {sending ? `Sending ${results.length} of ${run.total}…` :
            run && unresolved.length ? "Some deliveries are unconfirmed. Check the inbox before sending again." : ""}
        </p>
      )}
      {run && !onSent && (
        <div className="receipt">
          <div className="run-summary" role="status">
            <strong>{accepted.length} of {run.total} accepted</strong>
            <span>{queued} {queued === 1 ? "delivery" : "deliveries"} queued</span>
            <span>{sending ? `Sending… ${results.length}/${run.total}` : `${run.elapsed} ms`}</span>
          </div>
          {run.total === 1 && accepted[0]?.receiptId && (
            <a className="inbox-link" href={`#event/${accepted[0].receiptId}/lab`}>View delivery attempts and receiver results →</a>
          )}
          {sending && <progress aria-label="Requests completed" value={results.length} max={run.total} />}
          {!sending && unresolved.length > 0 && (
            <div className="send-error">
              <p>{unresolved.length} unconfirmed. {unresolved.some(r => r.status === 401)
                ? "Reload to check your demo session." : unresolved.some(r => r.status === 429)
                ? "Demo limit reached. Wait a minute before retrying. If storage is full, use your existing receipts." : "Retry with the same IDs to avoid duplicates."}</p>
              <button type="button" onClick={() => send(unresolved, accepted)}>Retry unconfirmed</button>
            </div>
          )}
          {!sending && (
            <details>
              <summary>{run.total === 1 ? "Request details" : "View request results"}</summary>
              <ol aria-label="Ingress results">
                {results.map(row => (
                  <li key={row.eventId}>
                    <strong>{row.orderId}</strong>
                    <span>{row.status ? `HTTP ${row.status}` : "No reply"}</span>
                    <code>Event {row.eventId}</code>
                    {row.receiptId ? <a href={`#event/${row.receiptId}/lab`}><code>Receipt {row.receiptId}</code></a> : "No receipt confirmed"}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

export function RequestExample({ url }: { url: string }) {
  const [example] = useState(() => requestExample(url, samples(1)[0]));
  const [feedback, setFeedback] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(example);
      setFeedback("Request copied.");
    } catch {
      setFeedback("Select the command and copy it manually.");
    }
  }

  return (
    <div className="example">
      <h2>Send from a terminal</h2>
      <p>In Bash, set <code>APLOGS_KEY</code> to your source key. Run the command twice to verify that you get the same receipt.</p>
      <pre><code>{example}</code></pre>
      <button type="button" onClick={copy}>Copy request</button>
      <span className="copy-status" role="status">{feedback}</span>
      <h2>Webhook URL</h2>
      <p>Use a unique <code>X-Event-Id</code> for each new event.</p>
      <code className="endpoint">{url}</code>
    </div>
  );
}
