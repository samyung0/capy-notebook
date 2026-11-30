import { USE_MSW } from '@/api/auth';
import { qk } from '@/api/client';
import { queryClient } from '@/api/queryClient';
import type { User } from '@/api/types';
import { CollabSocket } from './socket';

/** Opens the tab's collaboration socket for a room about to join on it, so
 * its JOIN does not wait for the connection (`CollabSocket.warm`). Under MSW
 * the mock rooms have no socket, and a token naming no URL warms nothing.
 * Returns the release. */
export const warmSocket = (url: string | undefined) =>
  USE_MSW || !url ? () => undefined : CollabSocket.warm(url);

/** `warmSocket` for an open whose token has not answered yet: the tab's
 * socket once a room has used one this page load, else the URL /api/me names
 * (the one every token names), so a page's first room connects beside its
 * token request (Epo 2026-11-30). */
export const warmTabSocket = () =>
  warmSocket(
    CollabSocket.tabUrl() ??
      queryClient.getQueryData<User>(qk.me)?.collaborationUrl
  );
