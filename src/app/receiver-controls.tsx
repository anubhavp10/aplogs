import { useState } from "react";

export const labels = { fulfillment: "Fulfillment", audit_log: "Audit Log" };
const modes = ["healthy", "failing", "slow"] as const;
export type Receiver = keyof typeof labels;
export type Mode = typeof modes[number];

interface Props {
  receiver: Receiver;
  initial: Mode;
  reset: () => void;
}

export function ReceiverControls({ receiver, initial, reset }: Props) {
  const [mode, setMode] = useState(initial);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const name = labels[receiver];

  async function request(next?: Mode) {
    setPending(true);
    setMessage(next ? "Saving…" : "Testing…");
    try {
      const start = performance.now();
      const response = await fetch(`/api/demo/receivers/${receiver}${next ? `?mode=${next}` : ""}`, {
        method: next ? "PATCH" : "POST",
        headers: { "X-Aplogs-Demo": "1", "Content-Type": "application/json" },
        body: next ? undefined : "{}",
        redirect: "error",
      });
      if (response.status === 401) return reset();
      const data = await response.json();
      if (data.receiver !== receiver || !modes.includes(data.mode) || (next && data.mode !== next)) {
        throw new Error();
      }
      setMode(data.mode);
      setMessage(next ? "" : `HTTP ${response.status} · ${Math.round(performance.now() - start)} ms`);
    } catch {
      setMessage(next ? "Save failed. Reload to check the mode." : "Test failed. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="receiver" id={receiver} tabIndex={-1}>
      <div>
        <strong>{name}</strong>
        <div role="status" aria-label={`${name} result`}>{message}</div>
      </div>
      <div className="switches">
        <div role="radiogroup" aria-label={`${name} mode`}>
          {modes.map((option) => (
            <label key={option}>
              <input type="radio" name={receiver} value={option} checked={mode === option}
                disabled={pending} onChange={() => request(option)} />
              <span>{option === "healthy" ? "Healthy" : option === "failing" ? "Failing" : "Slow"}</span>
            </label>
          ))}
        </div>
        <button type="button" disabled={pending} aria-label={`Test ${name}`} onClick={() => request()}>Test</button>
      </div>
    </div>
  );
}
