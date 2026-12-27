/// <reference lib="webworker" />

import { openPdf } from '@/lib/pdfWorker';
import { pdfPageLayer } from './pdfPageLayer';
import type {
  DrawnPdfPage,
  PdfPagesRequest,
  PdfPagesResponse,
} from './pdfPages';

const workerScope = self as unknown as DedicatedWorkerGlobalScope;
const post = (message: PdfPagesResponse) => workerScope.postMessage(message);

const QUALITIES = [0.85, 0.7, 0.5];

async function jpegOf(
  canvas: OffscreenCanvas,
  maxBytes: number
): Promise<Pick<DrawnPdfPage, 'jpeg' | 'pixels'>> {
  const { height, width } = canvas;
  for (const quality of QUALITIES) {
    const jpeg = await canvas.convertToBlob({ quality, type: 'image/jpeg' });
    if (jpeg.size <= maxBytes) return { jpeg, pixels: { height, width } };
  }
  // A noisy scan: smaller reads better than any blurrier.
  const smaller = new OffscreenCanvas(
    Math.ceil(width * 0.75),
    Math.ceil(height * 0.75)
  );
  const context = smaller.getContext('2d');
  if (!context) throw new Error('No 2D canvas');
  context.drawImage(canvas, 0, 0, smaller.width, smaller.height);
  return jpegOf(smaller, maxBytes);
}

async function draw({
  box = [0, 0, 1000, 1000],
  edge,
  layers,
  maxBytes,
  maxPages,
  pages,
  shared,
  source,
}: PdfPagesRequest) {
  const loading = openPdf(
    source instanceof Blob
      ? { data: new Uint8Array(await source.arrayBuffer()) }
      : source,
    { stopAtErrors: false }
  );
  try {
    const pdf = await loading.promise;
    if (maxPages !== undefined && pdf.numPages > maxPages)
      return post({ count: pdf.numPages, type: 'too_many_pages' });
    const numbers =
      pages ?? Array.from({ length: pdf.numPages }, (_, i) => i + 1);
    const pageBytes = shared ? Math.floor(maxBytes / numbers.length) : maxBytes;
    for (const number of numbers) {
      post({ number, type: 'drawing' });
      const page = await pdf.getPage(number);
      const points = page.getViewport({ scale: 1 });
      const [left, top, right, bottom] = box;
      const width = (points.width * (right - left)) / 1000;
      const height = (points.height * (bottom - top)) / 1000;
      const scale = edge / Math.max(width, height);
      const viewport = page.getViewport({
        offsetX: (-points.width * left * scale) / 1000,
        offsetY: (-points.height * top * scale) / 1000,
        scale,
      });
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(width * scale)),
        Math.max(1, Math.round(height * scale))
      );
      await page.render({
        // JPEG has no transparency.
        background: '#fff',
        // PDF.js draws on any 2D context; its types name the DOM's only.
        canvasContext: canvas.getContext(
          '2d'
        ) as unknown as CanvasRenderingContext2D,
        // As on screen: printing leaves out pen marks not flagged for it.
        intent: 'display',
        viewport,
      }).promise;
      const layer = layers ? await pdfPageLayer(page) : undefined;
      page.cleanup();
      const jpeg = await jpegOf(canvas, pageBytes);
      // Safari keeps a dropped canvas's pixels for a while.
      canvas.width = 0;
      post({
        page: {
          ...jpeg,
          layer,
          number,
          points: { height: points.height, width: points.width },
        },
        total: numbers.length,
        type: 'page',
      });
    }
    post({ type: 'done' });
  } finally {
    await loading.destroy();
  }
}

workerScope.onmessage = ({ data }: MessageEvent<PdfPagesRequest>) => {
  draw(data).catch((error: unknown) =>
    post({
      message: error instanceof Error ? error.message : String(error),
      name: error instanceof Error ? error.name : '',
      type: 'error',
    })
  );
};
