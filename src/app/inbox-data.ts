import type { Receiver } from "./receiver-controls.tsx";

export const pageSize = 25;
export const states = {
  failed: "Needs attention",
  retrying: "Retrying",
  in_flight: "Sending",
  pending: "Queued",
  acknowledged: "Acknowledged",
};
export type State = keyof typeof states;

export interface Destination {
  receiver: Receiver;
  total: number;
  failed: number;
  retrying: number;
  pending: number;
  inFlight: number;
  acknowledged: number;
  orders: number;
  withoutOrder: number;
  nextRetry: string | null;
}

export interface Delivery {
  id: string;
  receiptId: string;
  eventId: string;
  orderId: string | null;
  receiver: Receiver;
  state: State;
  receivedAt: string;
  updatedAt: string;
  nextAttemptAt: string | null;
  leaseExpiresAt: string | null;
  attempt: number | null;
  outcome: "acknowledged" | "http_error" | "network_error" | "unknown" | null;
  status: number | null;
  error: string | null;
  durationMs: number | null;
  otherReceiver: Receiver | null;
  otherState: State | null;
}

export interface Snapshot {
  now: string;
  worker: "ok" | "stale" | "starting";
  heartbeat: string | null;
  destinations: Destination[];
  deliveries: Delivery[];
  total: number;
}

export function interval(ms: number) {
  const seconds = Math.ceil(Math.max(0, ms) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
}

export function retryTime(at: string, now: number) {
  const remaining = Date.parse(at) - now;
  return remaining > 0 ? `Retry in ${interval(remaining)}` : "Retry due";
}

export function responseLabel(row: Pick<Delivery, "status" | "error" | "outcome" | "state">) {
  if (row.status !== null) return `HTTP ${row.status}`;
  if (row.error === "lease_expired") return "Lease expired";
  if (row.error === "deadline_exceeded") return "Timed out";
  if (row.error === "network_error") return "Network error";
  if (row.outcome === "unknown") return "Unknown outcome";
  return row.state === "in_flight" ? "Awaiting reply" : "No response yet";
}

export function nextAction(row: Delivery, now: number, available: boolean) {
  if (row.state === "acknowledged") return "No action needed";
  if (row.state === "failed") {
    if (row.outcome === "unknown") return "Verify the outcome before resending";
    if (row.status && row.status >= 400 && row.status < 500 && ![408, 429].includes(row.status)) {
      return "Check the request and credentials";
    }
    return "Check the receiver";
  }
  if (row.state === "in_flight") {
    return row.leaseExpiresAt && Date.parse(row.leaseExpiresAt) <= now ? "Awaiting lease recovery" : "Waiting for a reply";
  }
  if (row.state === "retrying" && row.nextAttemptAt) return retryTime(row.nextAttemptAt, now);
  return available ? "Waiting for a slot" : "Waiting for worker";
}
