import { clerkActive, isPublicPath, likelySignedOut } from '@/lib/clerkSession';
import { holdAuthTokens } from './auth';
import { queryClient } from './queryClient';
import { restoreLastAccount } from './queryPersistence';

/** A signed-in page opened by a visitor Clerk's cookies say has a session:
 * its code starts with the entry (main.tsx), and it draws from the last
 * account's stored cache while Clerk confirms the session, its requests
 * waiting for Clerk's token (2026-10-18). */
export const signedInBoot =
  clerkActive && !isPublicPath(location.pathname) && !likelySignedOut();

if (signedInBoot) holdAuthTokens();

/** The account that wrote this browser's stored cache, its queries restored
 * when the store is this release's and fresh; null with none, or when the
 * boot is not a signed-in one. */
export const lastAccount: Promise<string | null> = signedInBoot
  ? restoreLastAccount(queryClient)
  : Promise.resolve(null);
