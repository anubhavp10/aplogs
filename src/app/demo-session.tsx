"use client";

import { useCallback, useEffect, useState } from "react";
import { EventControls, RequestExample } from "./demo-lab.tsx";
import { Icon, Wordmark } from "./icons.tsx";
import { Appearance, Guide, ServiceStatus, Welcome } from "./welcome.tsx";
import { Inbox } from "./inbox.tsx";
import { type Mode, type Receiver, ReceiverControls } from "./receiver-controls.tsx";

interface Demo {
  expiresAt: string;
  source: { id: string; name: string; hasKey: boolean };
  receivers: Receiver[];
  receiverModes: Record<Receiver, Mode>;
}

const demoPost = { method: "POST", headers: { "X-Aplogs-Demo": "1" } };

function showLab() {
  return ["#lab", "#fulfillment", "#audit_log"].includes(window.location.hash);
}

export function DemoSession({ hasCookie }: { hasCookie: boolean }) {
  const [demo, setDemo] = useState<Demo | null>(null);
  const [eventPath, setEventPath] = useState("");
  const [reports, setReports] = useState("");
  const [lab, setLab] = useState(false);
  const [busy, setBusy] = useState(hasCookie);
  const [key, setKey] = useState("");
  const [message, setMessage] = useState("");
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    function navigate() {
      setLab(showLab());
      setReports(window.location.hash.match(/^#reports(?:\/[^/]+)?$/)?.[0] ?? "");
      setEventPath(window.location.hash.match(/^#event\/(.*)$/)?.[1] || "");
      window.scrollTo(0, 0);
    }
    navigate();
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);

  useEffect(() => {
    if (!demo || reports || eventPath || document.activeElement?.closest(".delivery-list")) return;
    const receiver = lab ? window.location.hash.slice(1) : "";
    if (receiver === "fulfillment" || receiver === "audit_log") {
      document.getElementById(receiver)?.focus();
    } else {
      const title = document.querySelector<HTMLElement>(lab ? ".demo h1" : ".inbox h1");
      title?.focus({ preventScroll: true });
    }
  }, [demo, lab, reports, eventPath]);

  useEffect(() => {
    if (!hasCookie) return;
    const controller = new AbortController();
    async function restore() {
      const response = await fetch("/api/demo/session", { signal: controller.signal });
      if (response.status === 401) return;
      if (!response.ok) throw new Error();
      setDemo(await response.json());
    }
    restore().catch(() => {
      if (!controller.signal.aborted) setMessage("Could not load your demo. Try again.");
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false);
    });
    return () => controller.abort();
  }, [hasCookie]);

  async function start() {
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/demo/session", demoPost);
      if (response.status === 429) return setMessage("Demo sessions are busy. Try again in one minute.");
      if (!response.ok) throw new Error();
      setDemo(await response.json());
    } catch {
      setMessage("Could not open your demo. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const reset = useCallback(() => {
    setKey("");
    setConfirming(false);
    setDemo(null);
    setMessage("Your demo has expired. Start a new session to continue.");
  }, []);

  async function issueKey() {
    if (!demo) return;
    setBusy(true);
    setMessage("");
    setConfirming(false);
    setKey("");
    try {
      const response = await fetch(`/api/demo/sources/${demo.source.id}/key`, demoPost);
      if (response.status === 429) return setMessage("Too many changes. Try again in one minute.");
      if (response.status === 401 || response.status === 404) return reset();
      if (!response.ok) throw new Error();
      setKey((await response.json()).key);
      setDemo({ ...demo, source: { ...demo.source, hasKey: true } });
    } catch {
      setMessage("Could not retrieve a key. Reload the page to check its status.");
    } finally {
      setBusy(false);
    }
  }

  async function checkKey() {
    if (!demo) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(`/api/ingress/${demo.source.id}`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (response.status === 401) {
        setKey("");
        setMessage("This key is no longer valid. Reload to check the session.");
        return;
      }
      if (!response.ok) throw new Error();
      setMessage(`Key verified for ${demo.source.name}.`);
    } catch {
      setMessage("Could not reach the source. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function copyKey() {
    try {
      await navigator.clipboard.writeText(key);
      setMessage("Key copied.");
    } catch {
      setMessage("Select the key and copy it manually.");
    }
  }

  const viewingReports = !!reports || eventPath.split("/").length === 5;
  return (
    <>
      <header className="app-bar">
        <Wordmark />
        {demo && (
          <nav aria-label="Workspace">
            <a href="#inbox" aria-current={viewingReports || lab || eventPath.endsWith("/lab") ? undefined : "page"}><Icon name="inbox" />Inbox</a>
            <a href="#reports" aria-current={viewingReports ? "page" : undefined}><Icon name="reports" />Reports</a>
            <a href="#lab" aria-current={lab || eventPath.endsWith("/lab") ? "page" : undefined}><Icon name="lab" />Demo lab</a>
          </nav>
        )}
        <div className="utilities">
          <Guide />
          <Appearance />
        </div>
      </header>
      {demo && !lab && <Inbox sourceId={demo.source.id} key={`inbox-${demo.source.id}`} reset={reset} eventPath={eventPath} reports={reports} />}
      <div className="demo" key={demo?.source.id} hidden={!demo || !lab}>
        <section aria-busy={busy}>
          {demo && (
            <>
              <div className="lab-heading">
                <h1 tabIndex={-1}>Demo lab</h1>
                <span>{demo.source.name} · Expires {new Date(demo.expiresAt).toLocaleString()}</span>
              </div>
              <EventControls sourceId={demo.source.id} />
              <a className="inbox-link" href="#inbox">View deliveries in inbox</a>
              <h2>Receiver simulator</h2>
              <p>Set Fulfillment to <strong>Process then time out</strong> and send one event. The first attempt saves a record, then times out. The retry reuses it. Use Test to probe a receiver without sending an event.</p>
              {demo.receivers.map((receiver) => (
                <ReceiverControls key={receiver} receiver={receiver} initial={demo.receiverModes[receiver]} reset={reset} />
              ))}
              <h2 className="external">Source key</h2>
              {confirming ? (
                <>
                  <p>Replacing this key immediately disconnects senders using the current key.</p>
                  <button type="button" onClick={issueKey} disabled={busy}>Confirm replacement</button>
                  <button type="button" onClick={() => setConfirming(false)}>Cancel</button>
                </>
              ) : key ? (
                <>
                  <p>Copy the key before leaving. You can replace it later.</p>
                  <input aria-label="Source key" readOnly value={key} onFocus={(e) => e.target.select()} />
                  <button type="button" onClick={copyKey}>Copy key</button>
                  <button type="button" onClick={checkKey} disabled={busy}>Check access</button>
                  <button type="button" onClick={() => { setKey(""); setMessage(""); }}>Dismiss key</button>
                </>
              ) : demo.source.hasKey ? (
                <>
                  <p>A key is active. For security, it can only be viewed when you create it.</p>
                  <button type="button" onClick={() => setConfirming(true)}>Replace key</button>
                </>
              ) : (
                <>
                  <p>Use a key to authenticate requests from {demo.source.name}.</p>
                  <button type="button" onClick={issueKey} disabled={busy}>Create source key</button>
                </>
              )}
              <p role="status">{message}</p>
              <RequestExample url={`${window.location.origin}/api/ingress/${demo.source.id}`} />
            </>
          )}
        </section>
      </div>
      {!demo && <Welcome busy={busy} message={message} start={start} />}
      <footer><ServiceStatus /></footer>
    </>
  );
}
