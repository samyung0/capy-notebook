import { traceHeaders } from '@/lib/trace';

/** Whether MSW mocks are active (no Clerk / no Bearer token): in development
 * unless VITE_USE_MSW=false, and in a production build only with the MSW
 * benches' switch (VITE_BENCH_MSW), which deploys pin off (vite.config.ts). */
export const USE_MSW =
  import.meta.env.VITE_BENCH_MSW === 'true' ||
  (import.meta.env.VITE_USE_MSW !== 'false' &&
    import.meta.env.MODE === 'development');

type TokenGetter = () => Promise<string | null>;

let getTokenFn: TokenGetter | null = null;
/** While a page draws before Clerk answers (bootCache.ts), its requests wait
 * here for Clerk's token getter instead of going out without a token. */
let held: Promise<TokenGetter> | null = null;
let releaseHeld: ((fn: TokenGetter) => void) | undefined;

export function holdAuthTokens() {
  held ??= new Promise((resolve) => {
    releaseHeld = resolve;
  });
}

const never: TokenGetter = () => new Promise<never>(() => undefined);

function release(fn: TokenGetter) {
  releaseHeld?.(fn);
  releaseHeld = undefined;
  held = null;
}

export function setAuthTokenGetter(fn: TokenGetter | null) {
  getTokenFn = fn;
  // The held requests go with Clerk's token. Signed out they never go: the
  // page they were for moves to sign-in (AuthGate), and later requests go
  // without a token as before.
  release(fn ?? never);
}

/** Requests held for the last account's page never go with another account's
 * token: Clerk named someone else, whose client starts empty. */
export function dropHeldRequests() {
  release(never);
}

/**
 * Headers every outbound request carries. This is the only place all API calls
 * pass through, so the trace id is attached here rather than at each call site
 * — a request that skips it becomes untraceable across four services.
 */
export async function authHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = traceHeaders();
  if (USE_MSW) return headers;
  const getter = getTokenFn ?? (held && (await held));
  if (!getter) return headers;
  const token = await getter();
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}
