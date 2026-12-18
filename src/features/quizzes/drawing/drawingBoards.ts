import { useEffect, useState } from 'react';
import { api, isApiError } from '@/api/client';
import type { StoredDrawingLinks } from '@/api/types';
import { toBase64 } from '@/features/blocksuite/base64';
import type { BoardJson } from '@/features/blocksuite/boardJson';
import { modelPicture } from '@/lib/modelPicture';
import type { Answer } from '../grade';
import { isDrawingValue, storedDrawingId } from './drawingValue';

/** A stored drawing that is gone: its payer deleted it from Files › Canvas,
 * or it went with its quiz. The marks stay. */
export const DRAWING_DELETED = 'deleted';

/** Stored drawings' links fetched in this page, by id, or deleted. */
const fetched = new Map<
  string,
  Promise<StoredDrawingLinks | typeof DRAWING_DELETED>
>();

/** Stored drawings' boards fetched in this page, base64, by id. */
const boards = new Map<string, Promise<string | typeof DRAWING_DELETED>>();

/** A stored drawing's links, asked for afresh with `again`. A failure is
 * fetched again on the next view, not retried here. */
function fetchLinks(id: string, again = false) {
  let links = again ? undefined : fetched.get(id);
  if (!links) {
    links = api
      .get<StoredDrawingLinks>(`/drawings/${id}`)
      .catch((error: unknown) => {
        if (isApiError(error) && error.status === 404) return DRAWING_DELETED;
        fetched.delete(id);
        throw error;
      });
    fetched.set(id, links);
  }
  return links;
}

/** Opens the link `pick` names among a stored drawing's: null when the
 * drawing is deleted or holds no such link. The links last an hour or two and
 * this page's copy of them longer: one that no longer opens is asked for
 * again, once. */
async function openLink(
  id: string,
  pick: (links: StoredDrawingLinks) => string | undefined,
  signal?: AbortSignal
) {
  const read = async (again: boolean) => {
    const links = await fetchLinks(id, again);
    const url = links === DRAWING_DELETED ? undefined : pick(links);
    return url ? (signal ? fetch(url, { signal }) : fetch(url)) : null;
  };
  let response = await read(false);
  if (response && !response.ok) response = await read(true);
  if (response && !response.ok)
    throw new Error(`drawing fetch failed: ${response.status}`);
  return response;
}

/** A stored drawing's board, base64, or DRAWING_DELETED; fetched only to open
 * it, never for its thumbnail, which is its picture. Kept as board JSON in
 * the drawing's row (Epo 2026-12-12). */
export function fetchDrawingBoard(id: string) {
  let board = boards.get(id);
  if (!board) {
    board = api
      .get<BoardJson>(`/drawings/${encodeURIComponent(id)}/board`)
      // The converter brings yjs, which the app's first load leaves out.
      .then(async (json) => {
        const { boardFromJson } = await import(
          '@/features/blocksuite/boardJson'
        );
        return toBase64(boardFromJson(json));
      })
      .catch((error: unknown) => {
        if (isApiError(error) && error.status === 404) return DRAWING_DELETED;
        boards.delete(id);
        throw error;
      });
    boards.set(id, board);
  }
  return board;
}

/** One of a stored drawing's pictures, by the id its image block names: none
 * when the drawing holds no such picture. */
export async function fetchDrawingPicture(id: string, sourceId: string) {
  const response = await openLink(
    id,
    (links) =>
      links.pictures.find((picture) => picture.sourceId === sourceId)?.url
  );
  if (!response) return null;
  const blob = await response.blob();
  const links = await fetchLinks(id);
  const pic =
    links === DRAWING_DELETED
      ? undefined
      : links.pictures.find((p) => p.sourceId === sourceId);
  return pic?.modelUrl
    ? modelPicture(
        blob,
        JSON.stringify({ drawingId: id, sourceId }),
        pic.sizeBytes
      )
    : blob;
}
export async function fetchDrawingModel(
  id: string,
  sourceId: string,
  signal: AbortSignal
) {
  const response = await openLink(
    id,
    (links) => links.pictures.find((p) => p.sourceId === sourceId)?.modelUrl,
    signal
  );
  if (!response) throw new Error('Missing model');
  return response.text();
}

/** A stored drawing's own picture, the marking image its Done made, as a
 * link: null for one kept without it, or DRAWING_DELETED. `again` asks for
 * the links afresh, as an image whose link lapsed does. */
export const drawingImageUrl = (id: string, again = false) =>
  fetchLinks(id, again).then((links) =>
    links === DRAWING_DELETED ? links : (links.imageUrl ?? null)
  );

/** Forget fetched drawings after a delete or a new Done: the ids given, or
 * all. */
export function forgetDrawingBoards(ids: string[] | null) {
  if (!ids) {
    fetched.clear();
    boards.clear();
    return;
  }
  for (const id of ids) {
    fetched.delete(id);
    boards.delete(id);
  }
}

/** A drawing answer's board, base64, to open it: the device's, or with
 * `wanted` the stored one fetched through its link (the member and the
 * assignment's staff only); `failed` once that fetch failed or the drawing is
 * gone. Shared pages have no stored drawings, so they never fetch. */
export function useDrawingBoard(value: Answer, wanted = true) {
  const local = isDrawingValue(value) ? value.board : null;
  const id = local || !wanted ? null : storedDrawingId(value);
  const [held, setHeld] = useState<{ board: string | null; id: string } | null>(
    null
  );
  useEffect(() => {
    if (!id) return;
    let live = true;
    fetchDrawingBoard(id).then(
      (board) =>
        live &&
        setHeld({ board: board === DRAWING_DELETED ? null : board, id }),
      () => live && setHeld({ board: null, id })
    );
    return () => {
      live = false;
    };
  }, [id]);
  const here = held?.id === id ? held : null;
  return { board: local ?? here?.board ?? null, failed: here?.board === null };
}

/** A thumbnail's picture for an image: `src` once its link is here, `failed`
 * once it can't be shown, and `onError` for the image. */
export type PictureState = {
  failed: boolean;
  onError: () => void;
  src: string | undefined;
};

/** A stored drawing's picture (Epo 2026-12-10: every thumbnail of a drawing
 * is its picture, never its board drawn live), and `deleted` once its payer
 * deleted it. No `src` while it loads; failed when its links could not be
 * fetched (asked again on the next mount) or it was kept without a picture.
 * An image that won't load asks for fresh links once, as a page open past
 * their two hours needs, then is failed. */
export function useDrawingPicture(id: string | null) {
  const [held, setHeld] = useState<{
    id: string;
    url: string | null;
  } | null>(null);
  const [tries, setTries] = useState(0);
  const again = tries > 0;
  useEffect(() => {
    if (!id) return;
    let live = true;
    drawingImageUrl(id, again).then(
      (url) => live && setHeld({ id, url }),
      () => live && setHeld({ id, url: null })
    );
    return () => {
      live = false;
    };
  }, [id, again]);
  const here = held?.id === id ? held : null;
  const url = here?.url ?? null;
  return {
    deleted: url === DRAWING_DELETED,
    failed: (here !== null && url === null) || tries > 1,
    onError: () => setTries((count) => count + 1),
    src: url && url !== DRAWING_DELETED ? url : undefined,
  };
}
