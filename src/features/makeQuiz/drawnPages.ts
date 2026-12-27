import type { PdfPageLayer } from '@/features/files/pdfPageLayer';
import { drawPdfPages } from '@/features/files/pdfPages';
import { m } from '@/i18n';
import { bytesToBase64 } from '@/lib/base64';

/** The long side of an Office page sent to a run: what the model reads. */
const PAGE_EDGE = 1568;
/** A PDF page's: figures are cut out of it, so it is sent sharper than the model
 * reads it. */
const PDF_PAGE_EDGE = 2200;
/** Go takes a drawn page of at most 1 MiB. */
const PAGE_BYTES = 1 << 20;
const QUALITIES = [0.8, 0.6, 0.4];

/** A page as a run is sent it. */
export interface SentPage {
  jpegBase64: string;
  /** What a PDF page is: a typed one's indexed text goes too. */
  layer?: PdfPageLayer;
}

export interface DrawnPage extends SentPage {
  height: number;
  url: string;
  width: number;
}

const base64Of = async (blob: Blob) =>
  bytesToBase64(new Uint8Array(await blob.arrayBuffer()));

/** Draws pages of the PDF at `url`, giving each to `onDrawn` as it is done. */
export async function pdfRunPages(
  url: string,
  pages: readonly number[],
  onDrawn: (page: number, sent: SentPage) => void,
  signal: AbortSignal
) {
  const sent: Promise<void>[] = [];
  try {
    await drawPdfPages(
      {
        edge: PDF_PAGE_EDGE,
        layers: true,
        maxBytes: PAGE_BYTES,
        pages,
        source: { url },
      },
      signal,
      ({ jpeg, layer, number }) =>
        sent.push(
          base64Of(jpeg).then((jpegBase64) =>
            onDrawn(number, { jpegBase64, layer })
          )
        )
    );
  } finally {
    await Promise.all(sent);
  }
}

/** A page the Office runtime drew as a PNG, as the JPEG a run is sent: at most
 * PAGE_EDGE on its long side, at the best quality that fits Go's cap. */
export async function drawnPage(page: {
  bytes: ArrayBuffer;
}): Promise<DrawnPage> {
  const bitmap = await createImageBitmap(
    new Blob([page.bytes], { type: 'image/png' })
  );
  try {
    const scale = Math.min(
      1,
      PAGE_EDGE / Math.max(bitmap.width, bitmap.height)
    );
    const width = Math.round(bitmap.width * scale);
    const height = Math.round(bitmap.height * scale);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error(m.make_quiz_pages_unavailable());
    context.fillStyle = 'white';
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    for (const quality of QUALITIES) {
      const blob = await canvas.convertToBlob({ quality, type: 'image/jpeg' });
      if (blob.size <= PAGE_BYTES) {
        const jpegBase64 = await base64Of(blob);
        return {
          height,
          jpegBase64,
          url: `data:image/jpeg;base64,${jpegBase64}`,
          width,
        };
      }
    }
    throw new Error(m.make_quiz_pages_unavailable());
  } finally {
    bitmap.close();
  }
}
