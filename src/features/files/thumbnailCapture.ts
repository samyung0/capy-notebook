/**
 * Browser captures for the list cards (openwiki/thumbnails.md, Browser
 * captures): edited Office files and canvases, drawn in idle time, never on
 * the keystroke or save path, and uploaded to Go. An editor opening a file or
 * canvas whose card is missing, old or older than its saved document
 * captures it too (`captureOnOpen` for a viewer). Failures are logged once
 * and never retried: the card keeps its old image until the next capture.
 */

import { authHeaders } from '@/api/auth';
import { API_BASE, qk } from '@/api/client';
import { queryClient } from '@/api/queryClient';
import { whenIdle } from '@/lib/whenIdle';

/** Edits idle this long: draw the capture ahead. */
export const DRAW_AFTER_MS = 5000;
/** Edits idle this long: upload it. */
export const UPLOAD_AFTER_MS = 60_000;
/** Or this long after the first change since the last capture. */
export const UPLOAD_WITHIN_MS = 10 * 60_000;
/** Captures this size or larger are never sent: Go refuses a 128 KiB body. */
export const MAX_UPLOAD_BYTES = 128 << 10;
/**
 * A keepalive upload shares a 64 KiB budget: a larger capture leaving goes
 * as an ordinary request, which a closing page may cut (the next open draws
 * it again).
 */
export const MAX_KEEPALIVE_BYTES = 65_535;

/** Go refused an upload (`status`: 429 when another capture came first). */
export class ThumbnailUploadRefused extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Thumbnail capture refused: ${status}`);
    this.status = status;
  }
}

/** A drawn capture, with the auth headers fetched when it was drawn. */
export interface DrawnThumbnail {
  bytes: ArrayBuffer;
  /** For an upload as the page goes away, which has no time to fetch them. */
  headers: Record<string, string>;
}

/**
 * A draw that found nothing yet (a DOCX whose edit's layout had not landed):
 * the cycle stays, so the upload's own draw tries again.
 */
export const NOT_DRAWN_YET = 'not-drawn-yet';

/**
 * When a cycle draws and uploads. `drawAfterMs` null draws only when it
 * uploads (a canvas, whose draw is a long task: Epo 2026-12-08, as tldraw
 * renders a board after 60 s quiet and at least every 5 minutes).
 */
export interface CaptureTiming {
  drawAfterMs: number | null;
  uploadAfterMs: number;
  uploadWithinMs: number;
}

export const OFFICE_TIMING: CaptureTiming = {
  drawAfterMs: DRAW_AFTER_MS,
  uploadAfterMs: UPLOAD_AFTER_MS,
  uploadWithinMs: UPLOAD_WITHIN_MS,
};

export const CANVAS_TIMING: CaptureTiming = {
  drawAfterMs: null,
  uploadAfterMs: 60_000,
  uploadWithinMs: 5 * 60_000,
};

export interface ThumbnailCaptureOptions {
  /** The room has every edit and the user may edit now. */
  allowed: () => boolean;
  /** The WebP of the document as the editor holds it now; null for nothing to capture. */
  draw: () => Promise<DrawnThumbnail | null | typeof NOT_DRAWN_YET>;
  timing?: CaptureTiming;
  upload: (drawn: DrawnThumbnail, keepalive: boolean) => Promise<void>;
}

export interface ThumbnailCapture {
  dispose: () => void;
  /** A local edit reached the document. */
  edited: () => void;
  /**
   * Leaving the document while the page stays (a route change): draw what
   * is not captured yet and upload it. Resolves once it is sent.
   */
  flush: () => Promise<void>;
  /** The page is hiding or going away: upload what was drawn already. */
  leave: () => void;
  /**
   * The editor holds the document. When the file's card is older than its
   * saved document (Go's `thumbnailStale`: an agent's edit, an Undo, edits
   * whose browser closed before capturing), capture it now, as after an
   * edit. Only the first call of an open counts.
   */
  opened: (stale: boolean) => void;
  /**
   * An update from elsewhere (another editor, the agent, an Undo) reached the
   * document: a capture drawn before it is dropped, so the next upload draws
   * again. It starts no capture.
   */
  remote: () => void;
}

/** A drawn capture, with the local edits and remote updates it covers. */
type Ready = DrawnThumbnail & { edits: number; remotes: number };

export function createThumbnailCapture({
  allowed,
  draw,
  upload,
  timing = OFFICE_TIMING,
}: ThumbnailCaptureOptions): ThumbnailCapture {
  // Local edits seen, and how many the last capture covered (or gave up on).
  let edits = 0;
  let captured = 0;
  // Remote updates seen: a capture drawn before the latest one is stale.
  let remotes = 0;
  let openedSeen = false;
  // The cycle holds only the stale open, no local edit.
  let openedOnly = false;
  let ready: Ready | null = null;
  let drawTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let logged = false;

  const log = (error: unknown) => {
    if (logged) return;
    logged = true;
    console.warn('Thumbnail capture failed:', error);
  };
  // A failed draw ends its cycle (the edits since the last capture): no retry.
  const fail = (error: unknown) => {
    captured = edits;
    ready = null;
    log(error);
  };
  const drawNow = async () => {
    const at = edits;
    const seen = remotes;
    const drawn = await draw();
    // An update from elsewhere during the draw: the drawing may predate it,
    // and the cycle stays for the next upload's draw.
    if (disposed || drawn === NOT_DRAWN_YET || seen !== remotes) return null;
    if (drawn && drawn.bytes.byteLength >= MAX_UPLOAD_BYTES)
      throw new Error(`The capture is ${drawn.bytes.byteLength} bytes`);
    // Nothing to capture (an XLSX on another sheet) ends the cycle quietly.
    if (!drawn) captured = at;
    ready = drawn ? { ...drawn, edits: at, remotes: seen } : null;
    return ready;
  };
  const send = (blob: Ready, keepalive: boolean) => {
    const before = captured;
    captured = blob.edits;
    ready = null;
    clearTimeout(deadline);
    deadline = undefined;
    void upload(blob, keepalive).catch((error: unknown) => {
      // The edits are not captured: the next upload (a pending idle one,
      // the next edit's or leaving) sends them, drawn again when an update
      // from elsewhere came after this drawing. Nothing is retried here.
      // A stale open refused as too soon: another editor just captured the
      // file, and this one has nothing of its own to add, so the cycle ends.
      const takenElsewhere =
        openedOnly &&
        error instanceof ThumbnailUploadRefused &&
        error.status === 429;
      if (captured === blob.edits && !takenElsewhere) {
        captured = before;
        if (blob.remotes === remotes) ready ??= blob;
      }
      log(error);
    });
  };
  const capture = async () => {
    // Saving or paused: the pending timers stay, for a later upload.
    if (edits === captured || !allowed()) return;
    try {
      // Fresh after a pause; the 10-minute mark during typing draws now.
      const blob = ready?.edits === edits ? ready : await drawNow();
      if (blob && !disposed && allowed()) send(blob, false);
    } catch (error) {
      fail(error);
    }
  };

  const change = () => {
    if (disposed) return;
    edits++;
    clearTimeout(drawTimer);
    clearTimeout(idleTimer);
    if (timing.drawAfterMs !== null)
      drawTimer = setTimeout(() => {
        if (edits !== captured) drawNow().catch(fail);
      }, timing.drawAfterMs);
    idleTimer = setTimeout(() => void capture(), timing.uploadAfterMs);
    deadline ??= setTimeout(() => {
      deadline = undefined;
      void capture();
    }, timing.uploadWithinMs);
  };

  return {
    dispose: () => {
      disposed = true;
      ready = null;
      for (const timer of [drawTimer, idleTimer, deadline]) clearTimeout(timer);
    },
    edited: () => {
      openedOnly = false;
      change();
    },
    flush: () => capture(),
    leave: () => {
      if (ready && edits !== captured && allowed())
        send(ready, ready.bytes.byteLength < MAX_KEEPALIVE_BYTES);
    },
    opened: (stale) => {
      if (disposed || openedSeen) return;
      openedSeen = true;
      if (!stale) return;
      // One change to capture: uploaded now when the editor may, else by the
      // cycle's idle upload or leaving, as an edit's would be.
      openedOnly = edits === captured;
      change();
      void capture();
    },
    remote: () => {
      remotes++;
      ready = null;
    },
  };
}

/**
 * Tells `capture` the editor holds the document of `session`. Its stale card
 * counts once per session read: the editor can close and open again on the
 * same session (View and back) after that capture landed.
 */
export function openedOn(
  capture: ThumbnailCapture,
  session: { thumbnailStale?: boolean },
  seen: WeakSet<object>
) {
  capture.opened(!!session.thumbnailStale && !seen.has(session));
  seen.add(session);
}

let webp: Promise<boolean> | undefined;

/** Whether this browser encodes WebP from a canvas (Safari does not). */
export function canEncodeWebp(): Promise<boolean> {
  webp ??= (async () => {
    if (typeof OffscreenCanvas !== 'function') return false;
    const canvas = new OffscreenCanvas(1, 1);
    canvas.getContext('2d');
    const blob = await canvas.convertToBlob({ type: 'image/webp' });
    return blob.type === 'image/webp';
  })().catch(() => false);
  return webp;
}

/** Whose card a capture is: a file's or a canvas's. */
export type CaptureTarget = { fileId: string } | { canvasId: string };

/**
 * POST /api/files/{id}/thumbnail or /api/canvases/{id}/thumbnail. A
 * `keepalive` upload outlives the page and sends at once with the headers
 * fetched when the capture was drawn; any other fetches fresh ones.
 */
export async function uploadThumbnail(
  target: CaptureTarget,
  drawn: DrawnThumbnail,
  keepalive: boolean
) {
  const headers = keepalive ? drawn.headers : await authHeaders();
  const path =
    'fileId' in target
      ? `files/${encodeURIComponent(target.fileId)}`
      : `canvases/${encodeURIComponent(target.canvasId)}`;
  const response = await fetch(`${API_BASE}/${path}/thumbnail`, {
    body: drawn.bytes,
    headers: { ...headers, 'Content-Type': 'image/webp' },
    keepalive,
    method: 'POST',
  });
  if (!response.ok) throw new ThumbnailUploadRefused(response.status);
}

/**
 * A viewer's one capture of a card Go says is needed (`thumbnailNeeded`:
 * missing, from before 480 px cards, or older than the saved document), drawn
 * when the page is next idle so opening never waits on it. `draw` answers the
 * WebP, or null for nothing to draw yet. Once per call; a failure is logged
 * and dropped, and the next open tries again. Returns a cancel for unmount.
 */
export function captureOnOpen(
  target: CaptureTarget,
  draw: () => Promise<ArrayBuffer | null>
): () => void {
  let cancelled = false;
  const run = async () => {
    if (cancelled || !(await canEncodeWebp())) return;
    const bytes = await draw();
    if (cancelled || !bytes) return;
    if (bytes.byteLength >= MAX_UPLOAD_BYTES)
      throw new Error(`The capture is ${bytes.byteLength} bytes`);
    await uploadThumbnail(target, { bytes, headers: {} }, false);
    // Its read says the card is drawn now, so the next open draws nothing.
    if ('fileId' in target)
      void queryClient.invalidateQueries({ queryKey: qk.file(target.fileId) });
  };
  // whenIdle: Safari has no requestIdleCallback.
  const cancel = whenIdle(
    () =>
      void run().catch((error: unknown) =>
        console.warn('Thumbnail capture failed:', error)
      ),
    5000
  );
  return () => {
    cancelled = true;
    cancel();
  };
}
