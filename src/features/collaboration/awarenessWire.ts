import * as Y from 'yjs';
import { CURSOR_SEND_MS } from '@/features/notes/cursorThrottle';
import { base64ToBytes, bytesToBase64 } from '@/lib/base64';

// What note and canvas presence share on the wire. Kept apart from
// notes/notePresence.ts, whose caret code imports Slate: the canvas page
// imports this file and must not load Slate with it.

/** The room's cap on one awareness state (`MAX_AWARENESS_ENTRY`). */
export const MAX_PRESENCE_BYTES = 4 * 1024;

/** A Yjs position as a peer's `s` or `f` carries it: base64. */
export const encodePosition = (position: Y.RelativePosition) =>
  bytesToBase64(Y.encodeRelativePosition(position));

/** A position a peer's `s` or `f` names; null when it names none. */
export function decodePosition(value: string): Y.RelativePosition | null {
  try {
    const position = Y.decodeRelativePosition(base64ToBytes(value));
    // A caret names an item. One naming a root type (`tname`) is skipped:
    // resolving it would make the note's Y.Doc create that root type and keep
    // it, one per name a peer sends (Epo 2026-10-29, Q546).
    return position.tname === null ? position : null;
  } catch {
    return null;
  }
}

/** Calls `send` at most every `ms`, and once after the last `schedule`;
 * `send` reads what to send when it runs. */
export function throttled(send: () => void, ms = CURSOR_SEND_MS) {
  let last = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    timer = undefined;
    last = Date.now();
    send();
  };
  return {
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
    schedule() {
      if (timer) return;
      const wait = last + ms - Date.now();
      if (wait <= 0) run();
      else timer = setTimeout(run, wait);
    },
  };
}
