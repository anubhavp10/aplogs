import { useEffect, useRef, useState } from "react";

export function useLiveView<T extends { now: string }>(
  endpoint: string, reset: () => void, refreshDelay: (snapshot: T) => number | null,
) {
  const [data, setData] = useState<T & { query: string }>();
  const [missing, setMissing] = useState(false);
  const [failure, setFailure] = useState<{ query: string; reason: string }>();
  const [retrying, setRetrying] = useState(false);
  const failed = failure?.query === endpoint ? failure.reason : "";
  const refresh = useRef<() => void>(() => {});
  const [now, setNow] = useState(0);

  useEffect(() => {
    if (!endpoint) return;
    setRetrying(false);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let tick: ReturnType<typeof setInterval>;
    let loading = false;
    async function load(manual = false) {
      if (loading || document.hidden) return;
      loading = true;
      if (manual) setRetrying(true);
      clearTimeout(timer);
      let delay: number | null = 5000;
      try {
        const result = await fetch(endpoint, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
          cache: "no-store",
        });
        if (controller.signal.aborted) return;
        if (result.status === 401) return reset();
        if (result.status === 404) {
          setData(undefined);
          setFailure(undefined);
          setMissing(true);
          clearInterval(tick);
          delay = null;
          return;
        }
        if (result.status === 429) {
          delay = 60000;
          setFailure({ query: endpoint, reason: "Demo read limit reached. Retrying in one minute." });
          return;
        }
        if (!result.ok) throw new Error();
        const snapshot: T = await result.json();
        if (controller.signal.aborted) return;
        const time = Date.parse(snapshot.now);
        const start = performance.now();
        clearInterval(tick);
        setNow(time);
        delay = refreshDelay(snapshot);
        if (delay !== null) tick = setInterval(() => setNow(time + performance.now() - start), 1000);
        setData({ ...snapshot, query: endpoint });
        setMissing(false);
        setFailure(undefined);

      } catch {
        if (!controller.signal.aborted) {
          setFailure({ query: endpoint, reason: "Check your connection and try Refresh." });
        }
      } finally {
        loading = false;
        if (!controller.signal.aborted) setRetrying(false);
        if (delay !== null && !controller.signal.aborted) timer = setTimeout(resume, delay);
      }
    }
    const resume = () => load();
    refresh.current = () => load(true);
    load();
    document.addEventListener("visibilitychange", resume);
    return () => {
      controller.abort();
      clearInterval(tick);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [endpoint, reset, refreshDelay]);

  return { data, now, failed, missing, retrying, reload: () => refresh.current() };
}
