import { chunk } from '@/lib/useLoadedChunk';
import type { OfficeFormat } from './officeProtocol';

/** Each Office format's view: the route starts its import once the file's
 * row names the format (`prefetchOfficeFile`), and `FileViewer` renders it
 * without suspending once it is in. */
export const officeViewChunks = {
  docx: chunk(() => import('./DocxView')),
  pptx: chunk(() => import('./PptxView')),
  xlsx: chunk(() => import('./SheetView')),
} satisfies Record<OfficeFormat, unknown>;
