import path from 'node:path';
import type { Plugin, Rollup } from 'vite';

const BOARD = '/src/features/blocksuite/drawingBoard.ts';

/** The drawing board's built script files, for the app to prefetch once idle
 * (src/features/canvas/boardPrefetch.ts, Epo 2026-11-30): its chunk and the
 * chunks it imports statically, less those the app's page loads already.
 * Written into the built index.html as a JSON tag (`#board-files`), once
 * every file has its final name, so no chunk's code or source map changes.
 * The dev server writes none: it has no chunks. */
export function boardFiles(): Plugin {
  return {
    apply: 'build',
    name: 'board-files',
    transformIndexHtml: {
      handler(_html, { bundle, chunk, filename }) {
        if (!(bundle && chunk) || path.basename(filename) !== 'index.html')
          return;
        return [
          {
            attrs: { id: 'board-files', type: 'application/json' },
            children: JSON.stringify(boardFilesOf(bundle, chunk.fileName)),
            injectTo: 'head',
            tag: 'script',
          },
        ];
      },
      order: 'post',
    },
  };
}

function boardFilesOf(bundle: Rollup.OutputBundle, page: string) {
  const board = Object.values(bundle).find(
    (out) =>
      out.type === 'chunk' && out.moduleIds.some((id) => id.endsWith(BOARD))
  );
  if (!board) throw new Error(`No chunk holds ${BOARD}`);
  // `fileName` and the chunks it imports, past those in `seen`.
  const walk = (fileName: string, seen: Set<string>) => {
    if (seen.has(fileName)) return;
    seen.add(fileName);
    const out = bundle[fileName];
    if (out?.type === 'chunk')
      for (const imported of out.imports) walk(imported, seen);
  };
  const loaded = new Set<string>();
  walk(page, loaded);
  const files = new Set(loaded);
  walk(board.fileName, files);
  for (const fileName of loaded) files.delete(fileName);
  return [...files];
}
