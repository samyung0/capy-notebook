/** Runs `run` once the browser is idle, and at the latest after `timeout` ms
 * (also the wait where there is no requestIdleCallback: Safari). For boot
 * work that should not compete with the first page's chunks (Q908). Returns
 * the cancel. */
export function whenIdle(run: () => void, timeout = 2000) {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(run, { timeout });
    return () => cancelIdleCallback(id);
  }
  const timer = setTimeout(run, timeout);
  return () => clearTimeout(timer);
}

/** Loads code a page wants later once it is first idle, at the latest after
 * `limit` ms (for a page that never goes idle; `fallback` ms after the call
 * without requestIdleCallback, as in Safari), so it
 * then opens at once, offline too. Offline at that moment it waits for the
 * connection: the browser keeps a failed load until a reload. Returns the
 * cancel. */
export function preloadWhenIdle(
  load: () => void,
  limit = 5000,
  fallback = 2000
) {
  const go = () => {
    if (navigator.onLine === false)
      window.addEventListener('online', load, { once: true });
    else load();
  };
  if (typeof requestIdleCallback !== 'function') {
    const timer = setTimeout(go, fallback);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', load);
    };
  }
  const idle = requestIdleCallback(go, { timeout: limit });
  return () => {
    cancelIdleCallback(idle);
    window.removeEventListener('online', load);
  };
}
