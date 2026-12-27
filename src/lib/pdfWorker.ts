import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  GlobalWorkerOptions,
  getDocument,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

/* PDF.js inside our own workers: read a PDF's text (sourceAnalysis.worker) or
   draw its pages (pdfPages.worker) with no DOM. */

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// pdf.js asks for CMaps and the 14 standard fonts by name. Vite emits each as a
// same-origin asset, like the worker URL above, fetched only when a PDF uses
// one. Without the CMaps, text in non-embedded CJK fonts reads as nothing.
const cMapUrls = import.meta.glob<string>(
  '/node_modules/pdfjs-dist/cmaps/*.bcmap',
  { import: 'default', query: '?url' }
);
const fontUrls = import.meta.glob<string>(
  '/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}',
  { import: 'default', query: '?url' }
);

async function bundled(
  urls: Record<string, () => Promise<string>>,
  path: string
) {
  const url = urls[`/node_modules/pdfjs-dist/${path}`];
  if (!url) throw new Error(`PDF.js has no ${path}`);
  const response = await fetch(await url());
  if (!response.ok)
    throw new Error(`Could not load ${path} (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

class BundledCMapReader {
  async fetch({ name }: { name: string }) {
    return {
      cMapData: await bundled(cMapUrls, `cmaps/${name}.bcmap`),
      isCompressed: true,
    };
  }
}

class BundledFonts {
  fetch({ filename }: { filename: string }) {
    return bundled(fontUrls, `standard_fonts/${filename}`);
  }
}

/** A soft mask's kind and its transfer map, set as a context's filter. PDF.js
 * sets one, draws the mask once and restores the context. */
type MaskFilter = { luminosity: boolean; map: readonly number[] | null };

const MASK_FILTER = /^capy-mask:/;

/** PDF.js applies soft masks through SVG filters, which need a DOM; these name
 * the mask for `WorkerCanvases` to apply instead. A colour transfer function
 * (a printer's setting) is left out. */
class WorkerFilters {
  addFilter() {
    return 'none';
  }
  addHCMFilter() {
    return 'none';
  }
  addHighlightHCMFilter() {
    return 'none';
  }
  addAlphaFilter(map: readonly number[]) {
    return this.#mask({ luminosity: false, map });
  }
  addLuminosityFilter(map: readonly number[] | null) {
    return this.#mask({ luminosity: true, map });
  }
  destroy() {
    // Nothing held.
  }
  #mask(filter: MaskFilter) {
    return `capy-mask:${JSON.stringify(filter)}`;
  }
}

/** The part of a mask drawn, its transparency worked out as the SVG filter
 * does: the luminosity, or its own, through the transfer map. */
function maskPart(
  mask: OffscreenCanvas,
  { luminosity, map }: MaskFilter,
  x: number,
  y: number,
  width: number,
  height: number
) {
  const part = new OffscreenCanvas(width, height);
  const context = part.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('No 2D canvas');
  context.drawImage(mask, -x, -y);
  const image = context.getImageData(0, 0, width, height);
  const { data } = image;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = luminosity
      ? // Its colours count as far as they show.
        ((data[i]! * 0.3 + data[i + 1]! * 0.59 + data[i + 2]! * 0.11) *
          data[i + 3]!) /
        255
      : data[i + 3]!;
    data[i + 3] = map ? map[Math.round(alpha)]! : alpha;
  }
  context.putImageData(image, 0, 0);
  return part;
}

/** PDF.js's canvases without a DOM. */
export class WorkerCanvases {
  create(width: number, height: number) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No 2D canvas');
    let mask: MaskFilter | null = null;
    Object.defineProperty(context, 'filter', {
      get: () => 'none',
      set: (value: string) => {
        mask = MASK_FILTER.test(value)
          ? JSON.parse(value.replace(MASK_FILTER, ''))
          : null;
      },
    });
    const draw = context.drawImage.bind(context) as (
      ...args: unknown[]
    ) => void;
    context.drawImage = (...args: unknown[]) => {
      if (!mask) return draw(...args);
      const [source, x, y, w, h, ...to] = args as [
        OffscreenCanvas,
        ...number[],
      ];
      const part = maskPart(source, mask, x!, y!, w!, h!);
      mask = null;
      draw(part, ...to);
    };
    return { canvas, context };
  }
  destroy(held: { canvas: OffscreenCanvas }) {
    held.canvas.width = 0;
    held.canvas.height = 0;
  }
  reset(held: { canvas: OffscreenCanvas }, width: number, height: number) {
    held.canvas.width = width;
    held.canvas.height = height;
  }
}

/** Opens a PDF by its bytes, or by URL, whose pages load as they are read. */
export function openPdf(
  source: { data: Uint8Array } | { url: string },
  { stopAtErrors }: { stopAtErrors: boolean }
) {
  return getDocument({
    // PDF.js resolves a string against `window`, which a worker hasn't got.
    ...('url' in source ? { url: new URL(source.url) } : source),
    CanvasFactory: WorkerCanvases,
    CMapReaderFactory: BundledCMapReader,
    // Fonts load on the worker's own set. Drawn as paths instead, a font the
    // PDF names but doesn't hold loses its letters.
    disableFontFace: false,
    FilterFactory: WorkerFilters,
    isEvalSupported: false,
    // PDF.js reads only its `fonts`.
    ownerDocument: self as unknown as HTMLDocument,
    StandardFontDataFactory: BundledFonts,
    stopAtErrors,
    useWorkerFetch: false,
  });
}
