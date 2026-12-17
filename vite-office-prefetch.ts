import type { Plugin, Rollup } from 'vite';
import type { OfficePrefetchList } from './src/features/files/officeRuntimePrefetch';

/** The module a deck's frame opens it with (runtimeChunks['pptx:view']),
 * which imports the viewer's engine. */
const DECK_VIEWER = '/src/office-runtime/PptxViewer.tsx';
/** The viewer's engine (BetterOffice's `pptx/src/wasm/viewer.ts`). Named,
 * because the closure holds other engines it never fetches: `prewarm.ts`,
 * which the viewer imports, names the XLSX editor's. */
const DECK_ENGINE = /\/pptx_view_wasm_bg-[\w-]+\.wasm$/;
/** The faces every deck's viewer loads (pptxFonts.ts, `pptxDeckFaces([])`). */
const DECK_FACES = /\/CapySansLatin-(?:Regular|Bold)-[\w-]+\.ttf$/;

function chunkHolding(bundle: Rollup.OutputBundle, suffix: string) {
  return Object.values(bundle).find(
    (each): each is Rollup.OutputChunk =>
      each.type === 'chunk' &&
      Object.keys(each.modules).some((id) => id.endsWith(suffix))
  );
}

/** `root` and every chunk it imports statically, with their stylesheets. */
function closure(bundle: Rollup.OutputBundle, root: Rollup.OutputChunk) {
  const chunks = new Map<string, Rollup.OutputChunk>();
  const visit = (chunk: Rollup.OutputChunk) => {
    if (chunks.has(chunk.fileName)) return;
    chunks.set(chunk.fileName, chunk);
    for (const name of chunk.imports) visit(bundle[name] as Rollup.OutputChunk);
  };
  visit(root);
  return [...chunks.values()];
}

const files = (chunks: Rollup.OutputChunk[]) =>
  chunks.flatMap((chunk) => [
    chunk.fileName,
    ...(chunk.viteMetadata?.importedCss ?? []),
  ]);

export function officePrefetchList(
  bundle: Rollup.OutputBundle
): OfficePrefetchList {
  const entry = Object.values(bundle).find(
    (each): each is Rollup.OutputChunk =>
      each.type === 'chunk' && each.isEntry && each.name === 'officeRuntime'
  );
  const viewer = chunkHolding(bundle, DECK_VIEWER);
  if (!(entry && viewer))
    throw new Error('The Office runtime or its deck viewer was not built.');
  const boot = new Set(files(closure(bundle, entry)));
  const deck = closure(bundle, viewer);
  const assets = deck.flatMap((chunk) =>
    [...(chunk.viteMetadata?.importedAssets ?? [])].filter(
      (file) => DECK_ENGINE.test(`/${file}`) || DECK_FACES.test(`/${file}`)
    )
  );
  return {
    boot: [...boot].map((file) => `/${file}`),
    pptx: [...new Set([...files(deck), ...assets])]
      .filter((file) => !boot.has(file))
      .map((file) => `/${file}`),
  };
}

/**
 * Lists the Office frame's files in the app page (`#office-prefetch`), so the
 * app can fetch them into the HTTP cache before a file opens: the frame is
 * another origin of the same build, and its page names its files only once
 * it loads. Build only; a dev server lists none.
 */
export function officePrefetch(): Plugin {
  return {
    apply: 'build',
    name: 'office-prefetch',
    transformIndexHtml: {
      handler: (_html, { bundle, path: page }) => {
        if (!bundle || page !== '/index.html') return [];
        const entry = Object.values(bundle).find(
          (item) =>
            item.type === 'chunk' && item.isEntry && item.name === 'officeEntry'
        );
        if (!entry) throw new Error('Missing Office entry');
        return [
          {
            children: `if (/^\\/(files|workspaces)\\/[^/]+\\/?$/.test(location.pathname) && (location.pathname.startsWith('/files/') || new URLSearchParams(location.search).has('file'))) import(${JSON.stringify('/' + entry.fileName)}).catch(()=>{});`,
            injectTo: 'body-prepend',
            tag: 'script',
          },
          {
            attrs: { id: 'office-prefetch', type: 'application/json' },
            children: JSON.stringify(officePrefetchList(bundle)),
            injectTo: 'head',
            tag: 'script',
          },
        ];
      },
      order: 'post',
    },
  };
}
