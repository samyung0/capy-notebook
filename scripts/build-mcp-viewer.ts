/* Builds the MCP canvas viewer (src/mcp-viewer) into one HTML page, its script, styles
 * and KaTeX's fonts inline, which the Go server embeds and serves as ui://capy/canvas.
 * The server image builds from server/ alone, so the page is committed. MCP hosts
 * sandbox the page with no network, so it loads nothing.
 *   pnpm gen:mcp-viewer
 * src/mcp-viewer/canvas.build.test.ts checks the committed page is what this builds. */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin, transform } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
export const VIEWER_PAGE = `${root}server/internal/mcpserver/viewer/canvas.html`;
const VIEWER = `${root}src/mcp-viewer/`;
const KATEX = `${root}node_modules/katex/dist/`;
/** The files whose messages the page shows. */
const SHOWN = [
  `${VIEWER}canvas.ts`,
  `${root}src/features/blocksuite/boardPreview.ts`,
];
const MESSAGE_CALL = /\bm\.(\w+)\(/g;
const FONT_FACE = /@font-face\{([^}]*)\}/g;
const WOFF2 = /url\(([^)]+\.woff2)\)/;
const STUBBED = /\.css$|\/glyphOutlines$/;
const LOCALES_LIST = /^\.\.\/locales\/index\.js$/;
const ANY = /.*/;
const CLOSES_TAG = /<\/(script|style)/i;

/** Empty modules for what the page never runs: KaTeX's stylesheet (it's in the page),
 * the SVG export's glyph reader (fonts by address) and zod's locales list (English is
 * imported on its own), which `import { z } from 'zod'` keeps whole under esbuild. */
const stubs: Plugin = {
  name: 'viewer-stubs',
  setup(builder) {
    const stub = { namespace: 'stub', path: 'stub' };
    builder.onResolve({ filter: STUBBED }, () => stub);
    builder.onResolve({ filter: LOCALES_LIST }, ({ importer }) =>
      importer.includes('/zod/') ? stub : undefined
    );
    builder.onLoad({ filter: ANY, namespace: 'stub' }, () => ({
      contents: '',
      loader: 'js',
    }));
  },
};

/** The page as a string. */
export async function buildCanvasViewer() {
  const katexCss = await readFile(`${KATEX}katex.min.css`, 'utf8');
  const script = await build({
    alias: { '@': `${root}src`, '@/i18n': `${VIEWER}i18n.ts` },
    bundle: true,
    define: {
      'import.meta.env': '{}',
      KATEX_FONTS: JSON.stringify(await katexFonts(katexCss)),
      'process.env.NODE_ENV': '"production"',
      VIEWER_MESSAGES: JSON.stringify(await shownMessages()),
    },
    entryPoints: [`${VIEWER}canvas.ts`],
    format: 'iife',
    logLevel: 'warning',
    minify: true,
    platform: 'browser',
    plugins: [stubs],
    target: 'es2022',
    write: false,
  });
  const styles = await transform(
    katexCss.replace(FONT_FACE, '') +
      (await readFile(`${VIEWER}canvas.css`, 'utf8')),
    { loader: 'css', minify: true }
  );
  const js = script.outputFiles[0].text;
  if (CLOSES_TAG.test(js) || CLOSES_TAG.test(styles.code))
    throw new Error('The viewer would close its own <script> or <style>');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Capy canvas</title><style>${styles.code}</style></head><body><main class="viewer"><header class="bar"><h1 class="title" id="title"></h1><button class="open" id="open" type="button" hidden></button></header><div class="paper" id="paper"></div></main><script>${js}</script></body></html>\n`;
}

/** Each of KaTeX's faces as its stylesheet names it, with its WOFF2 bytes. */
function katexFonts(css: string) {
  return Promise.all(
    [...css.matchAll(FONT_FACE)].map(async ([, rule]) => {
      const prop = (name: string) => {
        const value = new RegExp(`${name}:([^;]+)`).exec(rule)?.[1];
        if (!value) throw new Error(`KaTeX face without ${name}: ${rule}`);
        return value;
      };
      const file = WOFF2.exec(rule)?.[1];
      if (!file) throw new Error(`KaTeX face without WOFF2: ${rule}`);
      return {
        family: prop('font-family'),
        style: prop('font-style'),
        weight: prop('font-weight'),
        woff2: (await readFile(`${KATEX}${file}`)).toString('base64'),
      };
    })
  );
}

/** The messages SHOWN calls, by locale. */
async function shownMessages() {
  const sources = await Promise.all(
    SHOWN.map((file) => readFile(file, 'utf8'))
  );
  const keys = [
    ...new Set(
      sources.flatMap((source) =>
        [...source.matchAll(MESSAGE_CALL)].map(([, key]) => key)
      )
    ),
  ];
  const files = (await readdir(`${root}messages`)).filter((file) =>
    file.endsWith('.json')
  );
  const byLocale = Object.fromEntries(
    await Promise.all(
      files.sort().map(async (file) => {
        const all: Record<string, string> = JSON.parse(
          await readFile(`${root}messages/${file}`, 'utf8')
        );
        const shown = keys.filter((key) => key in all);
        return [
          file.replace('.json', ''),
          Object.fromEntries(shown.map((key) => [key, all[key]])),
        ];
      })
    )
  );
  const missing = keys.filter((key) => !(key in byLocale.en));
  if (missing.length) throw new Error(`No English for ${missing.join(', ')}`);
  return byLocale;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const page = await buildCanvasViewer();
  await mkdir(dirname(VIEWER_PAGE), { recursive: true });
  await writeFile(VIEWER_PAGE, page);
  process.stdout.write(
    `${VIEWER_PAGE}: ${Math.round(Buffer.byteLength(page) / 1024)} KB\n`
  );
}
