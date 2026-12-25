import { setTimeout as delay } from "node:timers/promises";
import { database } from "./database.ts";
import { heartbeatMs } from "./heartbeat.ts";

const shutdown = new AbortController();
process.once("SIGINT", () => shutdown.abort());
process.once("SIGTERM", () => shutdown.abort());

const db = database();
let initialized = false;

try {
  while (!shutdown.signal.aborted) {
    try {
      if (!initialized) {
        await db.query(`
          CREATE TABLE IF NOT EXISTS worker_heartbeat (
            singleton boolean PRIMARY KEY CHECK (singleton),
            checked_in_at timestamptz NOT NULL
          )
        `);
        initialized = true;
      }
      const { rows } = await db.query(`
        INSERT INTO worker_heartbeat (singleton, checked_in_at)
        VALUES (true, clock_timestamp())
        ON CONFLICT (singleton) DO UPDATE SET checked_in_at = clock_timestamp()
        RETURNING checked_in_at
      `);
      console.log(JSON.stringify({ service: "aplogs-worker", heartbeat: rows[0].checked_in_at }));
    } catch {
      initialized = false;
      console.error("Could not save the worker heartbeat. Retrying on the next interval.");
    }
    await delay(heartbeatMs, undefined, { signal: shutdown.signal });
  }
} catch (error) {
  if (!(error instanceof Error && error.name === "AbortError")) throw error;
} finally {
  await db.end();
}
