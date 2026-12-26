import { once } from "node:events";
import type { AttemptResult, Claim } from "../../src/db/queue.ts";
import { runWorker } from "../../src/worker.ts";

// The parent can kill us mid send or supply a controlled receiver result.
const controlled = async (claim: Claim) => {
  const response = once(process, "message");
  process.send?.(claim);
  const [result] = await response;
  return result as AttemptResult;
};

await runWorker(process.argv.includes("--recover-only") ? undefined : controlled, 2_000);
