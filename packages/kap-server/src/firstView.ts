export function firstViewGate(signal: AbortSignal) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let timer: NodeJS.Timeout | undefined;
  let attaching = false;
  let released = false;
  function ready(): void {
    if (released) return;
    released = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', ready);
    if (!signal.aborted) resolve();
  }
  signal.addEventListener('abort', ready, { once: true });
  return {
    after: promise,
    listen() {
      if (!released && !attaching) timer = setTimeout(ready, 1_500).unref();
    },
    begin() {
      if (released || attaching) return;
      attaching = true;
      clearTimeout(timer);
      timer = setTimeout(ready, 15_000).unref();
    },
    ready,
  };
}
