import { focusManager, onlineManager } from '@tanstack/react-query';
import { api } from '@/api/client';
import { applyIngestStatuses } from '@/api/hooks';
import { queryClient } from '@/api/queryClient';
import type { FilePage } from '@/api/types';
import { fileIsIngesting } from '@/features/files/fileUtils';

/** How often the files still ingesting are asked after, all in one request.
 * The event streams patch them as they go (the open workspace's, and the
 * owner's notifications for standalone files), so this only catches a missed
 * event, or a workspace the tab no longer streams. */
export const INGEST_POLL_MS = 10_000;

/** `GET /api/files` takes at most this many ids. */
const POLL_IDS_MAX = 100;

interface Watch {
  /** How many of its watchers want an answer from a hidden tab too. */
  background: number;
  count: number;
  onEnd: Set<() => void>;
}

const watches = new Map<string, Watch>();
let timer: ReturnType<typeof setTimeout> | undefined;
let polling = false;
/** Set while a hidden tab waits to show again before it asks. */
let unsubscribeFocus: (() => void) | undefined;

const anyBackground = () =>
  [...watches.values()].some((watch) => watch.background > 0);

function schedule() {
  if (timer || polling || watches.size === 0) return;
  if (unsubscribeFocus) {
    if (!anyBackground()) return;
    unsubscribeFocus();
    unsubscribeFocus = undefined;
  }
  timer = setTimeout(() => void poll(), INGEST_POLL_MS);
}

async function poll() {
  timer = undefined;
  if (watches.size === 0) return;
  // A hidden tab asks nothing unless an upload's next wave waits on it; it
  // asks at once when it shows again.
  if (!(focusManager.isFocused() || anyBackground())) {
    unsubscribeFocus = focusManager.subscribe((focused) => {
      if (!focused) return;
      unsubscribeFocus?.();
      unsubscribeFocus = undefined;
      void poll();
    });
    return;
  }
  if (!onlineManager.isOnline()) return schedule();
  polling = true;
  const ids = [...watches.keys()].slice(0, POLL_IDS_MAX);
  try {
    const { items } = await api.get<FilePage>(
      `/files?${new URLSearchParams({
        id: ids.join(','),
        limit: String(ids.length),
        scope: 'all',
      })}`,
      { signal: AbortSignal.timeout(INGEST_POLL_MS) }
    );
    applyIngestStatuses(queryClient, items);
    const found = new Map(items.map((file) => [file.id, file]));
    for (const id of ids) {
      const file = found.get(id);
      const watch = watches.get(id);
      if (!watch) continue;
      watches.delete(id);
      // Still ingesting: to the back, so past 100 the next poll asks others.
      if (file && fileIsIngesting(file.status)) watches.set(id, watch);
      // Ready, failed, or gone (trashed, or no longer the caller's to read).
      else for (const end of watch.onEnd) end();
    }
  } catch {
    // Nothing learned; the next poll asks again.
  } finally {
    polling = false;
  }
  schedule();
}

/** Follows a file until its ingest ends, asked after with every other file
 * followed. `onEnd` hears a poll find it ready, failed or gone; the stream's
 * patches reach the files caches instead. `background` keeps asking from a
 * hidden tab, for a wait that holds back more uploads. Returns the unwatch. */
export function watchIngest(
  fileId: string,
  {
    background = false,
    onEnd,
  }: { background?: boolean; onEnd?: () => void } = {}
) {
  let watch = watches.get(fileId);
  if (!watch) {
    watch = { background: 0, count: 0, onEnd: new Set() };
    watches.set(fileId, watch);
  }
  const held = watch;
  held.count += 1;
  if (background) held.background += 1;
  if (onEnd) held.onEnd.add(onEnd);
  schedule();
  let watching = true;
  return () => {
    if (!watching) return;
    watching = false;
    if (onEnd) held.onEnd.delete(onEnd);
    if (background) held.background -= 1;
    held.count -= 1;
    if (held.count === 0 && watches.get(fileId) === held)
      watches.delete(fileId);
  };
}
