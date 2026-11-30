import { api } from '@/api/client';
import type {
  FileLinks,
  SourceCollaborationToken,
  SourceSession,
} from '@/api/types';
import { clearOfficeMarks, officeMark } from '@/lib/officeMarks';
import { cacheSource, readCachedSource } from '@/lib/sourceCache';
import { retireUndoPayloads, sawRoom } from '@/lib/undoPayloads';
import { warmSourceSocket } from './sourceProvider';

export type SourceOpenMode = 'view' | 'edit';

/**
 * What opening a source reads for View: the file's link, as a PDF view or a
 * download reads it, then the file's own bytes (Epo 2026-11-30: views show
 * no saved edits).
 */
export interface SourceView {
  /** The bytes; rejects with the download's failure. */
  base: Promise<Uint8Array<ArrayBuffer>>;
}

/** What opening a source reads for Edit: the editing session and its room
 * token, then the session's base bytes as soon as the session names them. */
export interface SourceEdit extends SourceView {
  credentials: SourceCollaborationToken;
  session: SourceSession;
}

interface Opens {
  edit: SourceEdit;
  view: SourceView;
}

/** One mode's part of an open; aborting `controller` stops its requests. */
interface Part<T> {
  controller: AbortController;
  open: Promise<T>;
}

type Parts = { [M in SourceOpenMode]?: Part<Opens[M]> };

/** An open the route started that a view or editor has not taken: View for
 * everyone, Edit beside it for an editor, each part taken on its own. */
interface Pending {
  fileId: string;
  parts: Parts;
  timer: ReturnType<typeof setTimeout>;
}

/** A started open nobody takes is dropped after this long (a quick switch). */
const PENDING_MS = 30_000;
let pending: Pending | null = null;
/** Files a mounted view shows, by how many views. */
const held = new Map<string, number>();

/** A view shows this file until the returned release: the route starts no
 * open for it meanwhile (its loader runs again on every search change).
 * Leaving the file before Edit took its part drops that part, and with it
 * the download it shared with the view (Q818 A). */
export function holdSource(fileId: string) {
  held.set(fileId, (held.get(fileId) ?? 0) + 1);
  return () => {
    const count = (held.get(fileId) ?? 1) - 1;
    if (count > 0) held.set(fileId, count);
    else {
      held.delete(fileId);
      if (pending?.fileId === fileId) dropPending();
    }
  };
}

/** The bytes at `url`: this device's copy when it still hashes to `sha`,
 * else the download, kept for the next open. Bytes named by no hash (a link
 * without one) are only downloaded. */
async function sourceBytes(
  sha: string,
  url: string,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  const cached = sha ? await readCachedSource(sha) : null;
  if (cached) {
    officeMark('base', { bytes: cached.byteLength, cached: true });
    return cached;
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  officeMark('base', { bytes: bytes.byteLength, cached: false });
  if (sha) void cacheSource(sha, bytes);
  return bytes;
}

/**
 * Starts the parts of one open together (Q608 A). Bytes both parts name by
 * one hash are downloaded once, and that download stops only once every part
 * has stopped.
 */
function startOpen(fileId: string, modes: readonly SourceOpenMode[]): Parts {
  clearOfficeMarks();
  officeMark('open', { modes: modes.join(',') });
  const download = new AbortController();
  const bases = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  // Bytes named by no hash share nothing.
  const bytes = (sha: string, url: string) => {
    const started = sha ? bases.get(sha) : undefined;
    if (started) return started;
    const read = sourceBytes(sha, url, download.signal);
    if (sha) bases.set(sha, read);
    return read;
  };
  let running = modes.length;
  const parts: Parts = {};
  for (const mode of modes) {
    const controller = new AbortController();
    const { signal } = controller;
    signal.addEventListener(
      'abort',
      () => {
        running -= 1;
        if (!running) download.abort();
      },
      { once: true }
    );
    if (mode === 'view') {
      const links = api
        .get<FileLinks>(`/files/${fileId}/links`, { signal })
        .then((value) => {
          officeMark('links');
          return value;
        });
      const base = links.then((value) =>
        bytes(value.sourceSHA256 ?? '', value.url)
      );
      // A caller that stops before awaiting the bytes leaves them unhandled.
      base.catch(() => {});
      const open = links.then(() => ({ base }));
      // So does a part nobody takes.
      open.catch(() => {});
      parts.view = { controller, open };
      continue;
    }
    const session = api
      .get<SourceSession>(`/files/${fileId}/source-session`, { signal })
      .then((value) => {
        officeMark('session', { mode });
        // A newer epoch retires the file's agent Undo payloads (Q122).
        retireUndoPayloads(value.fileId, value.epoch);
        return value;
      });
    const credentials = api
      .post<SourceCollaborationToken>(
        `/files/${fileId}/collaboration-token`,
        {},
        { signal }
      )
      .then((value) => {
        officeMark('token');
        sawRoom(value.room);
        // The room joins on this socket when its editor takes the open.
        warmSourceSocket(value.url);
        return value;
      });
    // The download starts with the session, not after the token.
    const base = session.then((value) =>
      bytes(value.baseSourceSHA256, value.sourceURL)
    );
    base.catch(() => {});
    const open = Promise.all([session, credentials]).then(([value, token]) => ({
      base,
      credentials: token,
      session: value,
    }));
    open.catch(() => {});
    parts.edit = { controller, open };
  }
  return parts;
}

function link(signal: AbortSignal | undefined, controller: AbortController) {
  if (signal?.aborted) controller.abort();
  else
    signal?.addEventListener('abort', () => controller.abort(), {
      once: true,
    });
}

/**
 * Starts opening a file the route knows is an Office file: the View read for
 * everyone and, for an editor, the edit session and room token beside it, for
 * the view or editor that mounts to take. One open waits at a time, so a
 * quick switch drops the earlier one (its download aborts), as does nobody
 * taking it.
 */
export function prefetchSourceOpen(fileId: string, canEdit: boolean) {
  if (held.has(fileId) || pending?.fileId === fileId) return;
  dropPending();
  pending = {
    fileId,
    parts: startOpen(fileId, canEdit ? ['view', 'edit'] : ['view']),
    timer: setTimeout(dropPending, PENDING_MS),
  };
}

function dropPending() {
  if (!pending) return;
  clearTimeout(pending.timer);
  for (const part of Object.values(pending.parts)) part.controller.abort();
  pending = null;
}

/** Another account signed in (or none): the open started for the previous
 * one, its room token included, goes untaken. */
export function dropSourceOpens() {
  dropPending();
}

/** The part the route started for this file and mode, or a new open;
 * aborting `signal` stops it either way. A View take leaves the edit part
 * for Edit pressed within the 30 s; an Edit take drops the View read made at
 * open, so a later View (the room turning read-only, a reopen) reads afresh
 * (Q818 A). */
export function takeSourceOpen<M extends SourceOpenMode>(
  fileId: string,
  mode: M,
  signal?: AbortSignal
): Promise<Opens[M]> {
  const controller = new AbortController();
  link(signal, controller);
  let part: Parts[M] | undefined;
  if (pending?.fileId === fileId) {
    part = pending.parts[mode];
    delete pending.parts[mode];
    if (mode === 'edit' || !pending.parts.edit) dropPending();
  }
  part ??= startOpen(fileId, [mode])[mode]!;
  link(controller.signal, part.controller);
  // A refused read or token stops the download it started.
  part.open.catch(() => controller.abort());
  return part.open;
}

/** The file's bytes, read on their own, never a part the route started:
 * Download saves them (Q818 A). */
export function readSourceBytes(fileId: string) {
  return startOpen(fileId, ['view']).view!.open.then(({ base }) => base);
}
