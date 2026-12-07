// Core of the browser request-rate probe: records every /api/* request a page
// sends, models the event stream MSW leaves out, and scores a timeline against
// candidate token buckets (the gateway's GCRA, burst = limit).
import { createRequire } from 'node:module';

// Playwright from the repository's own install.
const require = createRequire(new URL('../../../../package.json', import.meta.url));
export const { chromium, devices } = require('@playwright/test');

/** Milliseconds from a workspace move to the stream's open (its reconcile). */
const STREAM_OPEN_MS = 250;

/** In-page: find the QueryClient through a React DevTools hook, and stand in
 * for useEventStream (src/api/hooks.ts), which MSW never opens: on every move
 * into, out of or between workspaces, one connect, then `reconcile`'s refetch
 * of the active lists it feeds. */
export const initScript = `(() => {
  const roots = new Set();
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    renderers: new Map(), supportsFiber: true, isDisabled: false,
    inject(r) { const id = this.renderers.size + 1; this.renderers.set(id, r); return id; },
    onCommitFiberRoot(_id, root) { roots.add(root); },
    onCommitFiberUnmount() {}, onPostCommitFiberRoot() {}, onScheduleFiberRoot() {},
    setStrictMode() {}, checkDCE() {},
  };
  window.__findQC = () => {
    if (window.__qc) return window.__qc;
    for (const root of roots) {
      const stack = [root.current];
      let n = 0;
      while (stack.length && n < 500000) {
        const f = stack.pop(); n++;
        const c = f && f.memoizedProps && f.memoizedProps.client;
        if (c && typeof c.getQueryCache === 'function') { window.__qc = c; return c; }
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
      }
    }
    return null;
  };
  window.__stream = [];
  const wsOf = (p) => { const m = /^\\/workspaces\\/([^/]+)(?:\\/|$)/.exec(p); return m ? m[1] : ''; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const reconcile = (ws, at, tries) => {
    const qc = window.__findQC();
    // The shell (and its stream) mounts once the app has rendered.
    if (!qc || !document.querySelector('nav, main')) {
      if (tries < 400) setTimeout(() => reconcile(ws, at, tries + 1), 50);
      return;
    }
    const keys = [['notifications'], ['notifications', 'unread-count'], ['billing'], ['todo'], ['files', 'owned']];
    if (ws) keys.push(['workspace', ws, 'files'], ['workspace', ws, 'materials'], ['workspace', ws, 'topics']);
    const predicate = (q) => q.queryKey.includes('conversations') ||
      keys.some((k) => k.every((v, i) => same(q.queryKey[i], v)));
    const matched = qc.getQueryCache().findAll({ type: 'active', predicate }).map((q) => q.queryHash);
    window.__stream.push({ at: Date.now(), ws, matched, requested: at });
    qc.refetchQueries({ predicate, type: 'active' });
  };
  let current = null;
  const moved = () => {
    if (!window.__streamOn) return;
    const ws = wsOf(location.pathname);
    if (ws === current) return;
    current = ws;
    const at = Date.now();
    setTimeout(() => reconcile(ws, at, 0), ${STREAM_OPEN_MS});
  };
  window.__streamOn = true;
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (...args) { const out = original.apply(this, args); queueMicrotask(moved); return out; };
  }
  addEventListener('popstate', () => queueMicrotask(moved));
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', moved); else moved();
  // Tab hidden and shown again, as a switch to another browser tab and back.
  window.__refocus = () => {
    const desc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    setTimeout(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      window.dispatchEvent(new Event('focus'));
      delete document.visibilityState;
      if (desc) void desc;
    }, 1500);
  };
})();`;

/** A request path with its ids folded, for grouping. */
export function route(method, url) {
  const u = new URL(url);
  const path = u.pathname
    .split('/')
    .map((seg) =>
      /^[a-z]+_[A-Za-z0-9_.-]+$/.test(seg) ||
      /^[0-9a-f-]{16,}$/i.test(seg) ||
      /^\d+$/.test(seg) ||
      /^[A-Za-z0-9_-]{20,}$/.test(seg) ||
      /^(bio-office-|mock-)/.test(seg)
        ? '{id}'
        : seg
    )
    .join('/');
  return `${method} ${path}`;
}

/** server/internal/ratelimit/middleware.go classify, for the class bucket a
 * request takes on top of the general one. */
export function classOf(method, url) {
  const path = new URL(url).pathname;
  if (path.startsWith('/api/internal/')) return 'exempt';
  if (path.startsWith('/api/public/')) return 'public';
  if (path === '/api/edit-incidents') return 'incident';
  if (path.startsWith('/api/files/') && path.endsWith('/thumbnail')) return 'thumbnail';
  if (path.startsWith('/api/assignment-attempts/') && path.includes('/drawings/')) return 'upload';
  if (path === '/api/integrations' || path.startsWith('/api/integrations/') || (method === 'PATCH' && path === '/api/me'))
    return 'integration';
  if (path === '/api/voice-transcriptions' || (path.startsWith('/api/workspaces/') && path.endsWith('/voice-transcriptions')))
    return 'voice';
  if (path.startsWith('/api/workspaces/') && (path.endsWith('/review') || path.endsWith('/study/question-count')))
    return 'review';
  if (method === 'POST' && path.startsWith('/api/bank/questions/') && path.endsWith('/comments')) return 'bank-comment';
  if (method === 'POST' && ((path.startsWith('/api/workspaces/') && path.endsWith('/assignments')) ||
      (path.startsWith('/api/assignments/') && path.endsWith('/publish'))))
    return 'assignment';
  if (path.endsWith('/ai/copilot')) return 'editor';
  if (['/chat/stream', '/generate', '/extractions', '/check'].some((s) => path.endsWith(s))) return 'ai';
  if (['/sources/import', '/sources/import-inspect', '/sources/import-content'].some((s) => path.endsWith(s))) return 'import';
  if (['/files/blank', '/removed'].some((s) => path.endsWith(s))) return 'upload';
  return 'general';
}

/** Max requests in any `windowMs` sliding window, and when it starts. */
export function peak(times, windowMs = 60_000) {
  const t = [...times].sort((a, b) => a - b);
  let best = 0;
  let at = t[0] ?? 0;
  let j = 0;
  for (let i = 0; i < t.length; i++) {
    while (t[i] - t[j] >= windowMs) j++;
    if (i - j + 1 > best) {
      best = i - j + 1;
      at = t[j];
    }
  }
  return { at, count: best };
}

/** The gateway's GCRA (ratelimit.go Allow) with burst = limit: how many of
 * `times` it would refuse at `limit` a minute, starting from a full bucket. */
export function refused(times, limit) {
  const interval = Math.floor(60_000 / limit);
  const tolerance = interval * limit;
  let tat = 0;
  let count = 0;
  for (const now of [...times].sort((a, b) => a - b)) {
    const base = tat < now ? now : tat;
    const next = base + interval;
    if (now < next - tolerance) {
      count++;
      continue;
    }
    tat = next;
  }
  return count;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A recorder on one page: every /api/* request with its time and phase. */
export function record(page, t0) {
  const rows = [];
  const state = { phase: 'load', inflight: 0, last: Date.now() };
  page.on('request', (req) => {
    const url = req.url();
    let u;
    try {
      u = new URL(url);
    } catch {
      return;
    }
    if (!u.pathname.startsWith('/api/')) return;
    state.inflight++;
    state.last = Date.now();
    rows.push({
      at: Date.now() - t0,
      class: classOf(req.method(), url),
      method: req.method(),
      phase: state.phase,
      route: route(req.method(), url),
      url: u.pathname + u.search,
    });
  });
  const done = (req) => {
    try {
      if (!new URL(req.url()).pathname.startsWith('/api/')) return;
    } catch {
      return;
    }
    state.inflight = Math.max(0, state.inflight - 1);
    state.last = Date.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  return { rows, state };
}

/** Waits until no /api/* request is in flight and none has started for
 * `quietMs` (MSW answers each after about 1.1 s), at most `maxMs`. */
export async function networkIdle(rec, quietMs = 3500, maxMs = 60_000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    if (rec.state.inflight === 0 && Date.now() - rec.state.last >= quietMs)
      return Date.now() - start;
    await sleep(200);
  }
  return Date.now() - start;
}
