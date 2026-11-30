import { USE_MSW } from '@/api/auth';
import { CollabSocket } from './socket';

/** Opens the tab's collaboration socket for a room about to join on it, so
 * its JOIN does not wait for the connection (`CollabSocket.warm`). Under MSW
 * the mock rooms have no socket, and a token naming no URL warms nothing.
 * Returns the release. */
export const warmSocket = (url: string | undefined) =>
  USE_MSW || !url ? () => undefined : CollabSocket.warm(url);

/** `warmSocket` for an open whose token has not answered yet: the tab's
 * socket, once a room has used one this page load. */
export const warmTabSocket = () => {
  const url = CollabSocket.tabUrl();
  return url ? warmSocket(url) : () => undefined;
};
