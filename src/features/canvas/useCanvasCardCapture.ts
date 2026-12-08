import type { InfiniteData } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import * as Y from 'yjs';
import { authHeaders } from '@/api/auth';
import type { CanvasPage } from '@/api/canvas';
import { qk } from '@/api/client';
import { queryClient } from '@/api/queryClient';
import { toBase64 } from '@/features/blocksuite/base64';
import { drawBoardPreview } from '@/features/blocksuite/boardPreview';
import {
  CANVAS_TIMING,
  canEncodeWebp,
  createThumbnailCapture,
  type ThumbnailCapture,
  uploadThumbnail,
} from '@/features/files/thumbnailCapture';
import { rasterThumbnail, THUMBNAIL_WIDTH } from '@/office-runtime/thumbnail';

/** The card's 16:11 panel at the cards' width. */
const CARD = {
  height: Math.round((THUMBNAIL_WIDTH * 11) / 16),
  width: THUMBNAIL_WIDTH,
};

/**
 * The board as its list card (Epo 2026-12-08): everything on a workspace
 * canvas, drawn by the board preview list cards and results already use
 * (`drawBoardPreview`), centred in the card's panel on white, as WebP.
 */
export async function boardCard(doc: Y.Doc) {
  const svg = drawBoardPreview(
    toBase64(Y.encodeStateAsUpdate(doc)),
    CARD,
    'workspace'
  );
  const image = new Image(CARD.width, CARD.height);
  image.src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  await image.decode();
  return rasterThumbnail(image, CARD.width, CARD.height);
}

/** The card each canvas uploaded last, as a local URL its lists show. */
const shownCards = new Map<string, string>();

/**
 * The canvas lists show the uploaded card at once, from its bytes: no stream
 * event names a card, and lists read again would race reconnects (one marked
 * stale reads at the next, dropping a canvas taken back meanwhile and moving
 * the picker off the strokes its refused board keeps for copying). A list
 * read later carries the stored card's presigned link instead.
 */
export function showCard(id: string, bytes: ArrayBuffer) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'image/webp' }));
  const before = shownCards.get(id);
  shownCards.set(id, url);
  queryClient.setQueriesData<InfiniteData<CanvasPage>>(
    { queryKey: qk.canvases },
    (data) =>
      data && {
        ...data,
        pages: data.pages.map((page) => ({
          ...page,
          items: page.items.map((item) =>
            item.id === id ? { ...item, thumbnailUrl: url } : item
          ),
        })),
      }
  );
  if (before) URL.revokeObjectURL(before);
}

/**
 * A canvas's card follows its board as an Office file's follows its edits
 * (thumbnailCapture.ts), less often since its draw is a long task
 * (`CANVAS_TIMING`): drawn and uploaded a minute after the last local edit,
 * at least every 5 minutes while edits go on, and when the person leaves the
 * canvas in the app. A closed tab uploads nothing; its next open draws it,
 * since Go then says the card is older than the saved board (`needed`), as
 * for a missing card. Only while the person
 * may edit: the card is charged to the canvas's payer. Remote edits are the
 * editing peer's to capture.
 */
export function useCanvasCardCapture({
  canEdit,
  doc,
  id,
  needed,
  writer,
}: {
  /** The person may edit the board now (not paused, read-only or saving). */
  canEdit: boolean;
  doc: Y.Doc | null;
  id: string;
  /** Go's `thumbnailNeeded` from the canvas read; undefined until it reads. */
  needed: boolean | undefined;
  /** The board mounted with its tools: the person writes to it. */
  writer: boolean;
}) {
  const allowed = useRef(canEdit);
  allowed.current = canEdit;
  const neededRef = useRef(needed);
  neededRef.current = needed;
  const read = needed !== undefined;
  const capture = useRef<ThumbnailCapture | null>(null);
  useEffect(() => {
    if (!(doc && writer && read)) return;
    let cancelled = false;
    const onUpdate = (
      _update: Uint8Array,
      _origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction
    ) => {
      if (transaction.local) capture.current?.edited();
      else capture.current?.remote();
    };
    void canEncodeWebp().then((supported) => {
      if (!supported || cancelled) return;
      capture.current = createThumbnailCapture({
        allowed: () => allowed.current,
        draw: async () => {
          const [page, headers] = await Promise.all([
            boardCard(doc),
            authHeaders(),
          ]);
          return { bytes: page.bytes, headers };
        },
        timing: CANVAS_TIMING,
        upload: async (drawn, keepalive) => {
          await uploadThumbnail({ canvasId: id }, drawn, keepalive);
          showCard(id, drawn.bytes);
        },
      });
      doc.on('update', onUpdate);
      capture.current.opened(!!neededRef.current);
    });
    const leave = () => capture.current?.leave();
    const hidden = () => {
      if (document.visibilityState === 'hidden') leave();
    };
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      cancelled = true;
      doc.off('update', onUpdate);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hidden);
      // The page stays: draw and send what the person has not captured yet.
      const leaving = capture.current;
      capture.current = null;
      if (leaving) void leaving.flush().finally(leaving.dispose);
    };
  }, [doc, id, read, writer]);
}
