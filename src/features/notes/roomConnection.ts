import {
  deletedItemOf,
  isAccountForbiddenError,
  isApiError,
} from '@/api/client';
import { MATERIAL_TOKEN_STALE_MS, materialTokenQuery } from '@/api/hooks';
import { queryClient } from '@/api/queryClient';
import type { MaterialCollaborationToken } from '@/api/types';
import { reconnectDelay } from '@/features/collaboration/reconnectDelay';
import {
  COLLABORATION_FORBIDDEN_REASON,
  COLLABORATION_LATE_REASON,
  COLLABORATION_NOT_FOUND_REASON,
  COLLABORATION_OUTDATED_REASON,
  COLLABORATION_READ_ONLY_REASON,
  COLLABORATION_UNASSIGNED_ID_REASON,
} from './collaborationEvents';

/** What an editor does with a refused room connection. */
export type RoomRefusal =
  | 'readOnly'
  | 'deleted'
  | 'notFound'
  | 'forbidden'
  | 'outdated'
  | 'late'
  | 'unassigned'
  | 'retry';

/**
 * Classifies an authentication refusal by its reason, or by the token request
 * that failed before one could be sent (the provider then reports its own
 * "Failed to get token" text). `outdated`: this build's client protocol is
 * refused, so only a page reload helps. `late`: the session is older than the
 * room's collection window, so its edits go through the late merge.
 * `deleted`: the token request answered that the item was deleted (410
 * `item_deleted`, Q41), so unsent edits stay to copy (Q39). Anything
 * unnamed (an expired token, a room being reset) is worth retrying with a
 * fresh token.
 */
export function roomRefusal(reason: string, tokenError?: unknown): RoomRefusal {
  if (reason === COLLABORATION_OUTDATED_REASON) return 'outdated';
  if (reason === COLLABORATION_LATE_REASON) return 'late';
  if (reason === COLLABORATION_UNASSIGNED_ID_REASON) return 'unassigned';
  // A read token on reconnect is thrown by the token function itself, so the
  // provider wraps the reason in its own text.
  if (reason.includes(COLLABORATION_READ_ONLY_REASON)) return 'readOnly';
  if (deletedItemOf(tokenError)) return 'deleted';
  const status = isApiError(tokenError) ? tokenError.status : undefined;
  if (reason === COLLABORATION_NOT_FOUND_REASON || status === 404)
    return 'notFound';
  if (reason === COLLABORATION_FORBIDDEN_REASON || status === 403)
    return 'forbidden';
  return 'retry';
}

/**
 * Whether a refusal means this user no longer has the document, so its stored
 * edits go: the API's 404 for its token (a missing document, or one whose
 * access went), or its 403 for the document itself. The collaboration
 * service's reasons alone keep them: its "not found" is also a deleted item,
 * whose edits are offered (Q39), and its forbidden an account lock; the
 * page's read or the load-time sweep settles those. An account-level 403
 * (suspended, deletion pending) keeps them too.
 */
export function refusalDropsDrafts(
  refusal: RoomRefusal,
  tokenError?: unknown
): boolean {
  if (!isApiError(tokenError)) return false;
  if (refusal === 'notFound') return tokenError.status === 404;
  return (
    refusal === 'forbidden' &&
    tokenError.status === 403 &&
    !isAccountForbiddenError(tokenError)
  );
}

/** A refusal whose stored edits stay for now, written whole so they draw
 * alone: the item was deleted (Q39), or the collaboration service said it
 * was not found with no token answer behind it, which a deleted item says
 * too; the page's read decides. */
export const refusalKeepsDrafts = (
  refusal: RoomRefusal,
  tokenError?: unknown
) =>
  refusal === 'deleted' || (refusal === 'notFound' && !isApiError(tokenError));

/**
 * Sends a checkpoint request only once the room synced. The server handles a
 * connection's messages in order and answers the client's step 1 with its own
 * step 1 first, so a request sent at `synced` follows the step 2 carrying this
 * client's offline or restored edits. Sent earlier (once authenticated, say),
 * a store could answer it without them, and the receipt would claim edits the
 * server never saved. Returns whether it was sent; an unsent request goes out
 * when the room syncs.
 */
export function sendCheckpointRequest(
  room: { synced: boolean; send: (payload: string) => void },
  request: { id: string; flush?: boolean }
): boolean {
  if (!room.synced) return false;
  room.send(
    JSON.stringify({
      id: request.id,
      type: 'checkpoint-request',
      ...(request.flush && { flush: true }),
    })
  );
  return true;
}

/** How long a room join, or a lost room connection, may keep failing before
 * the editor says it cannot save. */
export const RECONNECT_GRACE_MS = 30_000;

interface ReconnectableProvider {
  connect(): unknown;
  disconnect(): void;
}

/**
 * Keeps an editor's room connection alive. The server can close one room on
 * the tab's shared socket (token expiry, eviction, an access recheck); the
 * provider then only emits `close`, never `disconnect`. This rejoins on that
 * socket with a fresh token after `reconnectDelay`, which grows while
 * refusals keep coming.
 */
export function roomReconnector({
  provider,
  onStuck,
}: {
  provider: () => ReconnectableProvider | null | undefined;
  /** Still not connected after RECONNECT_GRACE_MS while the browser is
   * online: from the join's start (`started`) or a lost connection. */
  onStuck: () => void;
}) {
  let attempts = 0;
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stuck: ReturnType<typeof setTimeout> | undefined;
  // `from`: when the wait began, earlier than now for a note's join (its
  // token request came before the editor).
  const watch = (from = Date.now()) => {
    if (stuck || disposed) return;
    stuck = setTimeout(
      () => {
        stuck = undefined;
        if (disposed) return;
        // Offline has its own status; keep waiting for the network instead.
        if (navigator.onLine) onStuck();
        else watch();
      },
      Math.max(0, from + RECONNECT_GRACE_MS - Date.now())
    );
  };
  const rejoin = (current: ReconnectableProvider) => {
    retry = undefined;
    if (disposed || provider() !== current) return;
    void current.connect();
  };
  const reconnect = () => {
    const current = provider();
    if (disposed || retry || !current) return;
    watch();
    current.disconnect();
    retry = setTimeout(() => rejoin(current), reconnectDelay(attempts++));
  };
  return {
    /** The provider's `close`. A socket close reconnects by itself. */
    closed(socketOpen: boolean) {
      if (socketOpen) reconnect();
      else watch();
    },
    /** Synced again. */
    connected() {
      attempts = 0;
      clearTimeout(stuck);
      stuck = undefined;
    },
    /** The socket dropped; the websocket provider retries by itself. */
    disconnected: () => watch(),
    dispose() {
      disposed = true;
      clearTimeout(retry);
      clearTimeout(stuck);
    },
    /** A refusal worth retrying with a fresh token. */
    refused: reconnect,
    /** Joined, and the room's answer waits on the user's open budget: the
     * room is reachable, so the wait never counts as stuck. */
    slowed() {
      clearTimeout(stuck);
      stuck = undefined;
    },
    /** A join started (at `at`, now by default), first or after a reload
     * (Epo 2026-10-23): one watch over all of it (a note's token request, a
     * JOIN never answered, a hung session request, a view never ready),
     * ended by `connected`; a slowed open clears it and offline keeps
     * waiting. */
    started: (at?: number) => watch(at),
  };
}

export type RoomReconnector = ReturnType<typeof roomReconnector>;

/** Whether the room provider's shared socket is still open, i.e. the server
 * closed only this room. */
export function socketOpen(provider: unknown): boolean {
  return (
    (provider as { socketStatus?: string } | null)?.socketStatus === 'connected'
  );
}

/** Tokens a note's first JOIN took: never one an earlier mount used, so no
 * two editing sessions start from one token's client id (Q236). */
const usedTokens = new Set<string>();

/** The token the page asked for with the note's read (CenterContent, Q618),
 * for a note editor's first JOIN instead of a second request (Epo
 * 2026-11-30): unused, and fresh by its query's stale time. Null asks for a
 * fresh one. */
export function firstRoomToken(
  materialId: string,
  token: MaterialCollaborationToken
) {
  if (usedTokens.has(token.token)) return null;
  const cached = queryClient.getQueryCache().find({
    exact: true,
    queryKey: materialTokenQuery(materialId).queryKey,
  });
  if (
    cached?.state.data !== token ||
    cached.isStaleByTime(MATERIAL_TOKEN_STALE_MS)
  )
    return null;
  usedTokens.add(token.token);
  return token;
}
