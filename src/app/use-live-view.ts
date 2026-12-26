import { useEffect, useRef, useState } from "react";

export function useLiveView<T extends { now: string }>(
  endpoint: string, reset: () => void, refreshDelay: (snapshot: T) => number | null,
) {
  const [data, setData] = useState<T & { query: string }>();
  const [missing, setMissing] = useState(false);
  const [failed, setFailed] = useState(false);
  const refresh = useRef<() => void>(() => {});
  const [now, setNow] = useState(0);

  useEffect(() => {
    if (!endpoint) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let tick: ReturnType<typeof setInterval>;
    let loading = false;
    async function load() {
      if (loading || document.hidden) return;
      loading = true;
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
          setMissing(true);
          clearInterval(tick);
          delay = null;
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
        setFailed(false);

      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        loading = false;
        if (delay !== null && !controller.signal.aborted) timer = setTimeout(load, delay);
      }
    }
    refresh.current = load;
    load();
    document.addEventListener("visibilitychange", load);
    return () => {
      controller.abort();
      clearInterval(tick);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", load);
    };
  }, [endpoint, reset, refreshDelay]);

  return { data, now, failed, missing, reload: () => refresh.current() };
}
