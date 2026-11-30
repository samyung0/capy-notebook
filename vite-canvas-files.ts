import path from 'node:path';
import type { Plugin, Rollup } from 'vite';

const BOARD = '/src/features/blocksuite/drawingBoard.ts';
/** The account's Canvas page and a workspace's canvas view. */
const PAGES = ['/src/routes/Canvas.tsx', '/src/routes/WorkspaceCanvas.tsx'];

/** The canvas's built files, for the app to prefetch
 * (src/features/canvas/canvasPrefetch.ts, Epo 2026-11-30): `board`, the
 * drawing board's chunk with the chunks it imports statically and their
 * styles; `pages`, the canvas pages' own, less the board's; both less what
 * the app's page loads already. Written into the built index.html as a JSON
 * tag (`#canvas-files`), once every file has its final name, so no chunk's
 * code or source map changes. The dev server writes none: it has no chunks. */
export function canvasFiles(): Plugin {
  return {
    apply: 'build',
    name: 'canvas-files',
    transformIndexHtml: {
      handler(_html, { bundle, chunk, filename }) {
        if (!(bundle && chunk) || path.basename(filename) !== 'index.html')
          return;
        return [
          {
            attrs: { id: 'canvas-files', type: 'application/json' },
            children: JSON.stringify(canvasFilesOf(bundle, chunk.fileName)),
            injectTo: 'head',
            tag: 'script',
          },
        ];
      },
      order: 'post',
    },
  };
}

export function canvasFilesOf(bundle: Rollup.OutputBundle, page: string) {
  const chunkOf = (id: string) => {
    const found = Object.values(bundle).find(
      (out) =>
        out.type === 'chunk' && out.moduleIds.some((each) => each.endsWith(id))
    );
    if (!found) throw new Error(`No chunk holds ${id}`);
    return found.fileName;
  };
  // `fileName`, its styles and the chunks it imports, past those in `seen`.
  const walk = (fileName: string, seen: Set<string>) => {
    if (seen.has(fileName)) return;
    seen.add(fileName);
    const out = bundle[fileName];
    if (out?.type !== 'chunk') return;
    for (const css of out.viteMetadata?.importedCss ?? []) seen.add(css);
    for (const imported of out.imports) walk(imported, seen);
  };
  const loaded = new Set<string>();
  walk(page, loaded);
  const board = new Set(loaded);
  walk(chunkOf(BOARD), board);
  const pages = new Set(board);
  for (const id of PAGES) walk(chunkOf(id), pages);
  return {
    board: [...board].filter((file) => !loaded.has(file)),
    pages: [...pages].filter((file) => !board.has(file)),
  };
}
