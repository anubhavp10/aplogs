import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons.tsx";

export function Appearance() {
  const [night, setNight] = useState(false);

  useEffect(() => {
    try {
      setNight(localStorage.getItem("aplogs-theme") === "night");
    } catch {
      setNight(false);
    }
  }, []);

  function toggle() {
    setNight(!night);
    try {
      localStorage.setItem("aplogs-theme", night ? "day" : "night");
    } catch {
      return;
    }
  }

  return (
    <button type="button" className="theme-switch" onClick={toggle} aria-label="Dark mode" aria-pressed={night}>
      <Icon name={night ? "sun" : "moon"} size={20} />
    </button>
  );
}

export function Guide() {
  const guide = useRef<HTMLDialogElement>(null);
  return (
    <>
      <button type="button" className="open-guide" aria-label="How it works" onClick={() => guide.current?.showModal()} aria-haspopup="dialog">
        <Icon name="guide" /><span>How it works</span>
      </button>
      <dialog ref={guide} aria-labelledby="guide-title" className="guide">
        <button type="button" aria-label="Close guide" onClick={() => guide.current?.close()}><Icon name="close" /></button>
        <h2 id="guide-title">How it works</h2>
        <ol>
          <li><Icon name="lab" /><div><strong>Send a webhook</strong>
            <p>Open Demo lab and send one event or a burst of 100. Each event goes to Fulfillment and Audit Log.</p></div></li>
          <li><Icon name="inbox" /><div><strong>Simulate an outage</strong>
            <p>Set Fulfillment to Failing and send another event. In the inbox, watch it retry while Audit Log continues to respond.</p></div></li>
          <li><Icon name="reports" /><div><strong>Recover failed deliveries</strong>
            <p>Switch Fulfillment back to Healthy. Automatic retries continue in the background. If retries have stopped, review the affected orders and retry just those deliveries. Check Reports for the outcome.</p></div></li>
        </ol>
        <p>Use synthetic data only. Tabs in this browser profile share your demo for 24 hours.</p>
      </dialog>
    </>
  );
}

export function ServiceStatus() {
  const [status, setStatus] = useState<{ label: string; online: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    async function check() {
      try {
        const response = await fetch("/api/ready", { signal: controller.signal });
        const data = await response.json();
        setStatus({
          online: response.ok,
          label: response.ok ? "All systems operational" : data.database === "ok" ? "Worker unavailable" : "Database unavailable",
        });
      } catch {
        if (!controller.signal.aborted) setStatus({ online: false, label: "Status unavailable" });
      }
    }
    check();
    const timer = setInterval(check, 30000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, []);

  return (
    <details className="service">
      <summary><span className={status ? status.online ? "online" : "offline" : "checking"} />
        {status?.label ?? "Checking services…"}<Icon name="chevron" size={14} /></summary>
      <div>
        <a href="/api/health" target="_blank" rel="noreferrer">Web service status <Icon name="arrow" size={16} /></a>
        <a href="/api/ready" target="_blank" rel="noreferrer">Database and worker status <Icon name="arrow" size={16} /></a>
      </div>
    </details>
  );
}

interface WelcomeProps {
  busy: boolean;
  message: string;
  start: () => void;
}

export function Welcome({ busy, message, start }: WelcomeProps) {
  return (
    <section className="welcome" aria-busy={busy}>
      <div className="airmail" aria-hidden="true" />
      <h1>Incident inbox</h1>
      <p>Follow webhook deliveries, investigate failures, and retry failed events.</p>
      <button type="button" className="launch" onClick={start} disabled={busy}>
        {busy ? "Opening demo…" : "Open demo"}<Icon name="arrow" size={21} />
      </button>
      <span className="privacy"><Icon name="lock" size={15} />Private demo · 24-hour session</span>
      <p role="status">{message}</p>
    </section>
  );
}
