/**
 * A viewer's drawing of its file's list card when Go says one is needed
 * (`thumbnailNeeded`, Epo 2026-12-08): a PDF's page 1, an image, a film's
 * first frame, as the 480 px WebP the ingest render and the Office captures
 * make (openwiki/thumbnails.md). Sent once per open by `captureOnOpen`.
 */

import type { PDFDocumentProxy } from 'pdfjs-dist';
import { useEffect, useRef } from 'react';
import type { ViewableFile } from '@/api/types';
import { rasterThumbnail, THUMBNAIL_WIDTH } from '@/office-runtime/thumbnail';
import { captureOnOpen } from './thumbnailCapture';

/** Draws the file's card once when it is needed and `draw` is there. */
export function useCardCapture(
  file: Pick<ViewableFile, 'id' | 'thumbnailNeeded'>,
  draw: (() => Promise<ArrayBuffer | null>) | null
) {
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const ready = !!draw;
  // Once per file and drawer: its deps change only when the file does or
  // Go's answer does (the read after the capture says it is no longer needed).
  useEffect(() => {
    if (!(file.thumbnailNeeded && ready)) return;
    return captureOnOpen({ fileId: file.id }, async () =>
      drawRef.current ? drawRef.current() : null
    );
  }, [file.id, file.thumbnailNeeded, ready]);
}

/** Page 1 of an open PDF, drawn at the card's width. */
export async function pdfCard(pdf: PDFDocumentProxy) {
  const page = await pdf.getPage(1);
  const { width } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: (2 * THUMBNAIL_WIDTH) / width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.min(
    Math.ceil(viewport.height),
    // Cards crop pages from the top: no more than the card keeps.
    4 * THUMBNAIL_WIDTH
  );
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No canvas to draw page 1 into');
  try {
    await page.render({ canvasContext: context, viewport }).promise;
    return (await rasterThumbnail(canvas, canvas.width, canvas.height)).bytes;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
    page.cleanup();
  }
}

/** An image file as its card: decoded already shrunk to the card's width. */
export async function imageCard(url: string) {
  const response = await fetch(url);
  if (!response.ok)
    throw new Error(`The image read failed: ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  const scaled =
    bitmap.width > 2 * THUMBNAIL_WIDTH
      ? await createImageBitmap(bitmap, {
          resizeQuality: 'high',
          resizeWidth: 2 * THUMBNAIL_WIDTH,
        })
      : bitmap;
  try {
    return (await rasterThumbnail(scaled, scaled.width, scaled.height)).bytes;
  } finally {
    bitmap.close();
    scaled.close();
  }
}

const FILM_WAIT_MS = 500;
const FILM_TRIES = 30;

/**
 * A film's first frame as its card, once its player shows one: the <video>
 * with its first frame decoded, a resting drawn film's poster, or its WebGPU
 * canvas. Null when none shows within about 15 s (no WebGPU, a slow load).
 */
export async function filmCard(root: () => HTMLElement | null) {
  for (let i = 0; i < FILM_TRIES; i++) {
    const frame = await shownFilmFrame(root());
    if (frame)
      return (await rasterThumbnail(frame.source, frame.width, frame.height))
        .bytes;
    await new Promise((resolve) => setTimeout(resolve, FILM_WAIT_MS));
  }
  return null;
}

async function shownFilmFrame(root: HTMLElement | null) {
  if (!root) return null;
  const video = root.querySelector('video');
  if (video) {
    // HAVE_CURRENT_DATA: the first frame is decoded.
    return video.readyState >= 2 && video.videoWidth
      ? { height: video.videoHeight, source: video, width: video.videoWidth }
      : null;
  }
  const poster = root.querySelector<HTMLImageElement>('img[src^="data:"]');
  const canvas = root.querySelector('canvas');
  if (!(poster || (canvas?.width && canvas.height))) return null;
  const image = new Image();
  image.src = poster?.src ?? canvas?.toDataURL() ?? '';
  await image.decode();
  return image.naturalWidth && image.naturalHeight
    ? { height: image.naturalHeight, source: image, width: image.naturalWidth }
    : null;
}
