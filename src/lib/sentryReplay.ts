// Sentry's Replay on its own, for startReplay's dynamic import: the entry's
// `@sentry/react` then leaves Replay's code out (observability.ts).
export { replayIntegration } from '@sentry/react';
