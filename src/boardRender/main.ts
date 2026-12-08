import '@/styles/tailwind.css';
import { toBase64 } from '@/features/blocksuite/base64';
import { mountDrawingBoard } from '@/features/blocksuite/drawingBoard';
import { loadKatex } from '@/features/graph/formula';

/* The question canvas picture service's page (board-render/, Epo 2026-12-08): a
 * quiz or bank question's board drawn by the app's own picture code, as Done in
 * the quiz editor draws it (`toImage`), so a canvas an MCP agent drew gets the
 * picture a teacher's would. The service's browser calls `capyRenderBoard` with
 * the board's saved document and takes the picture back, both base64. */

declare global {
  interface Window {
    capyRenderBoard: (board: string) => Promise<{ data: string; type: string }>;
  }
}

/** Every font the page's styles name (KaTeX's among them), loaded before the
 * first board. A formula is laid out once per page with the fonts loaded then
 * (formula.ts keeps the layout), and a note is captured as it is set: in the
 * app the teacher's screen has loaded them long before Done. */
const fontsLoaded = loadKatex().then(() =>
  Promise.allSettled([...document.fonts].map((face) => face.load()))
);

/** A board that does not load: the board's fault, not the page's (the
 * service answers it 422 and keeps the page). */
class BoardRefused extends Error {
  override name = 'BoardRefused';
}

window.capyRenderBoard = async (board) => {
  await fontsLoaded;
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;inset:0';
  document.body.append(host);
  const mounted = mountDrawingBoard(host, {
    board: 'question',
    readOnly: true,
    saved: board,
  });
  try {
    await mounted.ready.catch((error: unknown) => {
      throw new BoardRefused(
        error instanceof Error ? error.message : String(error)
      );
    });
    const picture = await mounted.toImage();
    return {
      data: toBase64(new Uint8Array(await picture.arrayBuffer())),
      type: picture.type,
    };
  } finally {
    mounted.unmount('drop');
    host.remove();
  }
};
