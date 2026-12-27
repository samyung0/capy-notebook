import type { PageRequest } from '@/api/chatStream';
import { api } from '@/api/client';
import type { ChatPageReq, FileLinks } from '@/api/types';
import { drawPdfPages, PdfPageError } from '@/features/files/pdfPages';
import { bytesToBase64 } from '@/lib/base64';

/** The gateway takes a page of at most 1 MiB. */
const PAGE_BYTES = 1 << 20;

/** The page as a base64 JPEG, or undefined when the file or the page can't be
 * drawn. Throws when it could not be fetched, which another tab may do. */
async function drawnPage(
  { bbox, edge, fileId, page }: PageRequest,
  signal: AbortSignal
) {
  try {
    const { url } = await api.get<FileLinks>(
      `/files/${encodeURIComponent(fileId)}/links`,
      { signal }
    );
    const [drawn] = await drawPdfPages(
      { box: bbox, edge, maxBytes: PAGE_BYTES, pages: [page], source: { url } },
      signal
    );
    if (!drawn) return;
    return bytesToBase64(new Uint8Array(await drawn.jpeg.arrayBuffer()));
  } catch (error) {
    if (error instanceof PdfPageError && (error.page || error.file)) return;
    throw error;
  }
}

/** Draws the PDF pages a running turn looks at (capture_page) and sends them
 * to it, one call at a time each. A call that ends, answered by another tab or
 * given up on, drops its page; so does `turn` aborting. A page that was not
 * sent is drawn again when a reconnect replays its request. The turn goes on
 * without a page that never comes, so a failure shows nothing. */
export function turnPages(turn: AbortSignal) {
  const drawing = new Map<string, AbortController>();
  turn.addEventListener('abort', () => {
    for (const call of drawing.values()) call.abort();
  });
  return {
    async asked(
      {
        conversationId,
        messageId,
      }: { conversationId: string; messageId: string },
      request: PageRequest
    ) {
      if (drawing.has(request.callId)) return;
      const call = new AbortController();
      drawing.set(request.callId, call);
      const { signal } = call;
      try {
        const jpeg = await drawnPage(request, signal);
        const body: ChatPageReq = { callId: request.callId, jpeg };
        await api.post(
          `/conversations/${conversationId}/messages/${messageId}/page`,
          body,
          { signal }
        );
      } catch {
        if (drawing.get(request.callId) === call)
          drawing.delete(request.callId);
      }
    },
    ended(callId: string) {
      drawing.get(callId)?.abort();
      drawing.delete(callId);
    },
  };
}
