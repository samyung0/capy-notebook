/* A PDF's pages as JPEGs, drawn in the user's browser: our servers never open
   a user's PDF to draw it. Each call has its own worker, so a page that takes
   too long is stopped with it and never holds up the tab. */

import type { PdfPageLayer } from './pdfPageLayer';

export interface DrawnPdfPage {
  jpeg: Blob;
  /** What the page is, when asked for. */
  layer?: PdfPageLayer;
  /** Counted from 1. */
  number: number;
  pixels: { height: number; width: number };
  /** The page's own size, in PDF points. */
  points: { height: number; width: number };
}

export interface PdfPagesRequest {
  /** Only this part of each page: left, top, right, bottom, each 0 to 1000. */
  box?: readonly [number, number, number, number];
  /** The longer side a page (or its `box`) is drawn at, in pixels. */
  edge: number;
  /** Say what each page is, too. */
  layers?: boolean;
  /** A page's largest JPEG; its quality drops to fit, then its size. */
  maxBytes: number;
  /** A PDF of more pages draws none. */
  maxPages?: number;
  /** Only these pages, in this order; every page when absent. */
  pages?: readonly number[];
  /** `maxBytes` is for all the pages together, shared evenly. */
  shared?: boolean;
  source: Blob | { url: string };
}

export type PdfPagesResponse =
  | { page: DrawnPdfPage; total: number; type: 'page' }
  | { number: number; type: 'drawing' }
  | { type: 'done' }
  | { count: number; type: 'too_many_pages' }
  | { message: string; name: string; type: 'error' };

export class TooManyPdfPagesError extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`The PDF has ${count} pages`);
    this.count = count;
  }
}

/** A `page` that can't be drawn, or a file PDF.js can't open and why; with
 * neither, drawing never started, as when its download fails. */
export class PdfPageError extends Error {
  readonly page?: number;
  readonly file?: 'password' | 'damaged';
  constructor(message: string, page?: number, file?: PdfPageError['file']) {
    super(message);
    this.page = page;
    this.file = file;
  }
}

const FILE_ERRORS: Partial<Record<string, PdfPageError['file']>> = {
  InvalidPDFException: 'damaged',
  PasswordException: 'password',
};

/** The longest one page (or opening the file) may take. The slowest ordinary
 * page measured is well under a second. */
const PAGE_TIMEOUT_MS = 30_000;

/** `onPage` gets each page as it is drawn, which a later one's failure keeps,
 * and how many there are to draw. */
export function drawPdfPages(
  request: PdfPagesRequest,
  signal?: AbortSignal,
  onPage?: (page: DrawnPdfPage, total: number) => void
): Promise<DrawnPdfPage[]> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('./pdfPages.worker.ts', import.meta.url),
      { name: 'pdf-pages', type: 'module' }
    );
    const drawn: DrawnPdfPage[] = [];
    let drawing: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (done: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      worker.terminate();
      done();
    };
    const fail = (message: string, name = '') =>
      settle(() =>
        reject(new PdfPageError(message, drawing, FILE_ERRORS[name]))
      );
    const stop = () => settle(() => reject(signal?.reason));
    const wait = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => fail('A PDF page took too long to draw'),
        PAGE_TIMEOUT_MS
      );
    };
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    worker.onmessage = ({ data }: MessageEvent<PdfPagesResponse>) => {
      if (data.type === 'drawing') {
        drawing = data.number;
        wait();
      } else if (data.type === 'page') {
        drawn.push(data.page);
        onPage?.(data.page, data.total);
      } else if (data.type === 'done') settle(() => resolve(drawn));
      else if (data.type === 'too_many_pages')
        settle(() => reject(new TooManyPdfPagesError(data.count)));
      else if (data.type === 'error') fail(data.message, data.name);
      // Anything else is PDF.js's own: it greets the page from the worker.
    };
    worker.onerror = (event) => fail(event.message || 'PDF drawing failed');
    wait();
    worker.postMessage(request);
  });
}
