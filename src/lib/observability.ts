/**
 * Browser error reporting (Sentry) for the app. Product analytics lives apart
 * in analytics.ts: Sentry answers "what broke", is loaded eagerly, and must
 * survive an ad blocker taking out analytics; PostHog answers "what did people
 * do". Public pages (summary, /share/*) load analytics only, never Sentry.
 */

import * as Sentry from '@sentry/react';
import { isApiError } from '@/api/client';
import { identifyAnalytics, identityKey } from '@/lib/analytics';
import { RELEASE } from '@/lib/release';
import { scrubRecordingEvent, stripUrlTokensDeep } from '@/lib/urlTokens';

const SENTRY_DSN = import.meta.env.VITE_SENTRY_DSN as string | undefined;
const APP_ENV =
  (import.meta.env.VITE_APP_ENV as string | undefined) ?? 'development';

export function initErrorReporting(): void {
  if (!SENTRY_DSN) return;
  Sentry.init({
    // Share and invite tokens in page, request and breadcrumb URLs open
    // what they name; only their shape leaves (stripUrlTokens).
    beforeBreadcrumb: (breadcrumb) => stripUrlTokensDeep(breadcrumb),
    beforeSend: (event, hint) =>
      isApiError(hint.originalException) ? null : stripUrlTokensDeep(event),
    dsn: SENTRY_DSN,
    environment: APP_ENV,
    // Network failures during a stream are expected when a user navigates away
    // mid-answer, and would otherwise dominate the error volume.
    ignoreErrors: ['AbortError', 'Failed to fetch', 'NetworkError'],
    release: RELEASE,
    // Replay joins later (startReplay). Replays are only captured for
    // sessions that errored. Notes and chat are private content, so recording
    // everyone by default is not acceptable.
    replaysOnErrorSampleRate: 0.1,
    replaysSessionSampleRate: 0,
    // Sampled rather than off: performance data is useful, but this app opens
    // long-lived SSE and WebSocket connections that would otherwise generate a
    // transaction per keystroke-driven save.
    tracesSampleRate: 0.1,
  });
  // Every other event (replay events with their url list, transactions)
  // passes the same scrub.
  Sentry.addEventProcessor((event) => stripUrlTokensDeep(event));
}

/** Adds Sentry's Replay, kept out of the entry (40 KB brotli, 131 KB to
 * parse; bench/app-load, 2026-12-02): main.tsx calls it once the first page
 * is in. A replay on error holds only what happened after it loaded. */
export function startReplay(): void {
  if (!SENTRY_DSN) return;
  import('./sentryReplay')
    .then(({ replayIntegration }) =>
      Sentry.addIntegration(
        replayIntegration({
          // Its page href, navigation and fetch spans hold the same URLs.
          beforeAddRecordingEvent: scrubRecordingEvent,
          // A drawing board's BlockSuite part (its canvas, cards and toolbars)
          // shows as a blank box; its menu, save status and card editors are
          // recorded as before. A pan or drag moves every card at each frame,
          // and recording those moves took 300–500 ms a gesture on a mid-range
          // laptop (UAT profile, 2026-12-08); the drawing itself is a canvas,
          // which replays never held. Each element inside is named too: rrweb
          // tests a changed attribute's own element only, and would otherwise
          // parse each moved card's style before dropping it.
          block: ['.capy-board > editor-host', '.capy-board > editor-host *'],
          blockAllMedia: true,
          maskAllText: true,
        })
      )
    )
    .catch(() => undefined);
}

// React 19 routes caught render errors here, including our own boundaries.
export const reportReactError = Sentry.reactErrorHandler((error, errorInfo) => {
  console.error('React error', error, errorInfo.componentStack);
});

let lastIdentityKey: string | undefined;

export function identifyUser(userId: string | null, email?: string): void {
  const key = identityKey(userId, email);
  if (lastIdentityKey === key) return;
  lastIdentityKey = key;
  if (SENTRY_DSN) Sentry.setUser(userId ? { id: userId } : null);
  identifyAnalytics(userId, email);
}
