import { setTimeout as delay } from "node:timers/promises";
import { database } from "./database.ts";
import { migrate } from "./db/migrate.ts";
import { type AttemptResult, type Claim, claimDelivery, finishAttempt, reclaimExpiredLeases } from "./db/queue.ts";
import { heartbeatMs } from "./heartbeat.ts";
import { deliverySender, policies } from "./delivery.ts";

type Sender = (claim: Claim) => Promise<AttemptResult>;

const globalCapacity = 8;
const destinationCapacity = 4;

function reportFailure(action: string, error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : "unknown";
  console.error(`Worker could not ${action} (${code}). Retrying on the next interval.`);
}

async function checkIn(maxAttempts: number) {
  const recovered = await reclaimExpiredLeases(maxAttempts);
  const { rows } = await database().query(`
    INSERT INTO worker_heartbeat (singleton, checked_in_at)
    VALUES (true, clock_timestamp())
    ON CONFLICT (singleton) DO UPDATE SET checked_in_at = clock_timestamp()
    RETURNING checked_in_at
  `);
  console.log(JSON.stringify({ service: "aplogs-worker", heartbeat: rows[0].checked_in_at, recovered }));
}

export async function runWorker(send?: Sender, leaseMs = 30_000, maxAttempts = policies.normal.attempts) {
  const shutdown = new AbortController();
  const stop = () => shutdown.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const db = database();

  async function pause(ms: number) {
    try {
      await delay(ms, undefined, { signal: shutdown.signal });
    } catch (error) {
      if (!shutdown.signal.aborted) throw error;
    }
  }

  async function deliver(claim: Claim, sender: Sender) {
    try {
      const result = await sender(claim);
      const saved = await finishAttempt(claim, result);
      console.log(JSON.stringify({
        service: "aplogs-worker",
        deliveryId: claim.deliveryId,
        generation: claim.generation,
        attempt: claim.attemptNumber,
        outcome: saved ? result.outcome : "stale",
      }));
    } catch (error) {
      // Leave the lease for recovery if the send or commit failed.
      reportFailure("process the delivery", error);
    }
  }

  async function dispatch() {
    if (!send) return;
    const active = new Set<Promise<void>>();
    // One dispatcher commits each reservation before the next capacity check. HTTP runs concurrently.
    while (!shutdown.signal.aborted) {
      try {
        if (active.size >= globalCapacity) {
          await Promise.race(active);
          continue;
        }
        const claim = await claimDelivery(leaseMs, destinationCapacity);
        if (!claim) {
          await pause(250);
          continue;
        }
        const task = deliver(claim, send).finally(() => active.delete(task));
        active.add(task);
      } catch (error) {
        reportFailure("claim a delivery", error);
        await pause(heartbeatMs);
      }
    }
    await Promise.all(active);
  }

  async function monitor() {
    while (!shutdown.signal.aborted) {
      try {
        await checkIn(maxAttempts);
      } catch (error) {
        reportFailure("check in", error);
      }
      await pause(heartbeatMs);
    }
  }

  try {
    while (!shutdown.signal.aborted) {
      try {
        await migrate(db);
        break;
      } catch (error) {
        reportFailure("initialize the database", error);
        await pause(heartbeatMs);
      }
    }
    await Promise.all([monitor(), dispatch()]);
  } finally {
    stop();
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await db.end();
  }
}

if (import.meta.main) {
  const profile = process.env.RETRY_PROFILE ?? "normal";
  if (profile !== "normal" && profile !== "demo") throw new Error("RETRY_PROFILE must be normal or demo");
  const origin = process.env.RECEIVER_ORIGIN ?? (process.env.NODE_ENV === "production" ? "" : "http://127.0.0.1:3000");
  if (!origin) throw new Error("Set RECEIVER_ORIGIN to the web service origin");
  const policy = policies[profile];
  await runWorker(deliverySender(origin, policy), 30_000, policy.attempts);
}
