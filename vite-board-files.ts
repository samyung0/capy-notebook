import type { Plugin } from 'vite';

const ID = 'virtual:board-files';
const RESOLVED = `\0${ID}`;
/** Stands in for the list in the built code until `renderChunk` writes it. */
const MARK = '__CAPY_BOARD_FILES__';
const MARKED = new RegExp(`(["'\`])${MARK}\\1`, 'g');
const BOARD = '/src/features/blocksuite/drawingBoard.ts';

/** `virtual:board-files`: the drawing board's built script files, its chunk
 * and the chunks it imports statically, less those the list's own chunk
 * loaded already, for the app to prefetch once idle
 * (src/features/canvas/boardPrefetch.ts, Epo 2026-11-30). Written with
 * Rollup's hash placeholders, so the chunk holding the list changes its own
 * hash with the board's. Empty while serving: the dev server has no chunks. */
export function boardFiles(): Plugin {
  let build = false;
  return {
    configResolved(config) {
      build = config.command === 'build';
    },
    load(id) {
      if (id !== RESOLVED) return null;
      return build
        ? `export default ${JSON.stringify(MARK)};`
        : 'export default [];';
    },
    name: 'board-files',
    renderChunk(code, chunk, _options, { chunks }) {
      if (!code.includes(MARK)) return null;
      const board = Object.values(chunks).find(({ moduleIds }) =>
        moduleIds.some((id) => id.endsWith(BOARD))
      );
      if (!board) throw new Error(`No chunk holds ${BOARD}`);
      // `fileName` and the chunks it imports, past those in `seen`.
      const walk = (fileName: string, seen: Set<string>) => {
        if (seen.has(fileName)) return;
        seen.add(fileName);
        for (const imported of chunks[fileName]?.imports ?? [])
          walk(imported, seen);
      };
      // The chunk holding the list, and what it imports, ran already.
      const loaded = new Set<string>();
      walk(chunk.fileName, loaded);
      const files = new Set(loaded);
      walk(board.fileName, files);
      for (const fileName of loaded) files.delete(fileName);
      return {
        code: code.replace(MARKED, JSON.stringify([...files])),
        map: null,
      };
    },
    resolveId(id) {
      return id === ID ? RESOLVED : null;
    },
  };
}
