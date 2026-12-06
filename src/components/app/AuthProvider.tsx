import { useAuth } from '@clerk/react';
// The provider that takes clerk-js's version; the same component as the
// public ClerkProvider, whose type omits it.
import { InternalClerkProvider as ClerkProvider } from '@clerk/react/internal';
import { useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { dropHeldRequests, setAuthTokenGetter, USE_MSW } from '@/api/auth';
import { lastAccount } from '@/api/bootCache';
import { api } from '@/api/client';
import { queryClient } from '@/api/queryClient';
import { startQueryPersistence } from '@/api/queryPersistence';
import type { User } from '@/api/types';
import { signInHref } from '@/features/auth/clerk';
import { CLERK_JS_VERSION } from '@/features/auth/clerkVersion';
import { forgetMadeMaterials } from '@/features/canvas/useCanvasMaterials';
import { forgetAssetLinks } from '@/features/materials/resolvedAssetLinks';
import { claimAccountData } from '@/lib/accountData';
import { isAuthForm, likelySignedOut } from '@/lib/clerkSession';
import { claimSentOpens } from '@/lib/sentOpens';
import { BootLoader } from './BootLoader';

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as
  | string
  | undefined;

type AuthProviderProps = {
  children: React.ReactNode;
  pending?: React.ReactNode;
};

function AuthTokenBridge({ children, pending }: AuthProviderProps) {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth();
  const identity = isLoaded ? (userId ?? null) : undefined;
  // The account that wrote the stored cache, read at boot (bootCache.ts):
  // a signed-in page draws from it while Clerk confirms the session, which
  // then keeps it or clears it (2026-10-18).
  const [last, setLast] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    void lastAccount.then(setLast);
  }, []);
  // Whose data the tab holds: Clerk's answer, or until then the last account.
  const account = identity === undefined ? last || undefined : identity;
  const confirmed = identity !== undefined;
  const [readyAccount, setReadyAccount] = useState<string | null | undefined>(
    undefined
  );
  const previousIdentity = useRef<string | null | undefined>(undefined);
  // A visitor Clerk most likely has no session for sees an auth form at once:
  // Clerk loads beside it, its methods wait for the load, and only a session
  // Clerk does find remounts the tree (Q905).
  const [early] = useState(
    () => isAuthForm(window.location.pathname) && likelySignedOut()
  );

  // Workspace/material responses contain requester-specific capabilities and
  // ownership. Never reuse them after sign-in, sign-out, or account changes.
  // The account's stored cache from its last visit goes in before the route
  // loaders run; signing out deletes it, as it deletes the source bytes and
  // agent Undo payloads kept on the device and the record of sent opens
  // (another account signing in does too, r1 M1) and drops an Office open
  // started for the previous account. Nothing moves before the boot's read
  // of the store, which may fill the client.
  useEffect(() => {
    if (account === undefined || last === undefined) return;
    if (previousIdentity.current !== account) {
      // The boot filled the client for the last account; for any other
      // account what it holds is someone else's.
      const bootFilled =
        previousIdentity.current === undefined &&
        account !== null &&
        account === last;
      if (!bootFilled) queryClient.clear();
      // Requests the last account's page made before Clerk answered are
      // that account's (before the token getter below releases them).
      if (previousIdentity.current !== undefined) dropHeldRequests();
      forgetMadeMaterials();
      forgetAssetLinks();
      // An Office open can only be pending after a page started one, so
      // the first identity has none, and the open code stays out of the
      // app's entry (Q908).
      if (previousIdentity.current !== undefined)
        import('@/features/files/sourceOpen')
          .then(({ dropSourceOpens }) => dropSourceOpens())
          .catch(() => undefined);
      claimSentOpens(account);
      previousIdentity.current = account;
    }
    let cancelled = false;
    let stop: (() => void) | undefined;
    void Promise.all([
      // The store is written only for an account Clerk confirmed.
      confirmed
        ? startQueryPersistence(queryClient, account, account === last)
        : undefined,
      claimAccountData(account),
    ]).then(([stopPersistence]) => {
      if (cancelled) return stopPersistence?.();
      stop = stopPersistence;
      setReadyAccount(account);
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [account, confirmed, last]);

  useEffect(() => {
    if (!isLoaded) return;
    setAuthTokenGetter(isSignedIn ? () => getToken() : null);
    return () => {
      setAuthTokenGetter(null);
    };
  }, [getToken, isLoaded, isSignedIn]);

  // Pages draw once the account they read for is claimed; before Clerk
  // answers, their requests wait for its token (src/api/auth.ts). The auth
  // forms drawn early have none. Early is the first wait only: a later
  // sign-out waits like any change of account.
  if (account === undefined || readyAccount !== account) {
    if (early && !identity && readyAccount === undefined)
      return <>{children}</>;
    if (pending !== undefined) return <>{pending}</>;
    return <BootLoader />;
  }
  return <>{children}</>;
}

/** No Clerk (the real-stack browser specs, a local run with no key): the server
 * says whose browser this is, and what it keeps is claimed before any read, as
 * sign-in does. Otherwise nothing is ever kept and a reopen reads whole. */
function ServerAccountBridge({ children, pending }: AuthProviderProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void api
      .get<User>('/me')
      .then(
        ({ id }) => claimAccountData(id),
        () => claimAccountData(null)
      )
      .then(() => {
        if (!cancelled) setReady(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (ready) return <>{children}</>;
  if (pending !== undefined) return <>{pending}</>;
  return <BootLoader />;
}

export function AppAuthProvider({ children, pending }: AuthProviderProps) {
  if (USE_MSW) return <>{children}</>;
  if (!PUBLISHABLE_KEY) {
    console.warn('VITE_CLERK_PUBLISHABLE_KEY missing — auth disabled');
    return (
      <ServerAccountBridge pending={pending}>{children}</ServerAccountBridge>
    );
  }
  return (
    <ClerkProvider
      // The exact build index.html starts for a visitor with a session, so
      // no visit pays the major tag's redirect (2026-12-03).
      __internal_clerkJSVersion={CLERK_JS_VERSION}
      afterSignOutUrl="/sign-in"
      // Capy draws its own auth forms: Clerk's prebuilt UI never loads
      // (2026-10-18, Q905).
      prefetchUI={false}
      publishableKey={PUBLISHABLE_KEY}
      signInUrl="/sign-in"
      signUpUrl="/sign-up"
    >
      <AuthTokenBridge pending={pending}>{children}</AuthTokenBridge>
    </ClerkProvider>
  );
}

/** Sends the visitor to /sign-in with this page in the `redirect_url` query,
 * which every auth page reads and keeps. Clerk's RedirectToSignIn puts it in
 * the hash (`/sign-in#/?redirect_url=`), which our auth pages never read. A
 * router move, not a page load: the app is already here (Q905). */
function RedirectToSignIn() {
  const router = useRouter();
  useEffect(() => {
    router.history.replace(signInHref());
  }, [router]);
  return null;
}

export function AuthGate({ children }: { children: React.ReactNode }) {
  if (USE_MSW || !PUBLISHABLE_KEY) return <>{children}</>;
  return <ClerkAuthGate>{children}</ClerkAuthGate>;
}

/** Before Clerk answers, only a page drawn from the last account's stored
 * cache reaches here (AuthTokenBridge). */
function ClerkAuthGate({ children }: { children: React.ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded || isSignedIn) return <>{children}</>;
  return <RedirectToSignIn />;
}
