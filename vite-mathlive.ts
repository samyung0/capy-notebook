import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Plugin, Rollup } from 'vite';

const MINIFIED_MATHLIVE = /\/mathlive\/mathlive(?:-ssr)?\.min\.mjs$/;
// MathLive's fenced-array rule, as its minified bundles write it.
const ARRAY_RULE = 'this.environmentName==="array"&&!this.isMultiline';

/** The pnpm patch's alignment rule in a minified MathLive bundle, which
 * holds the original rule twice (arnog/mathlive#3175). */
export function alignArrays(code: string) {
  if (code.split(ARRAY_RULE).length !== 3)
    throw new Error(
      'Review MathLive array alignment patch (arnog/mathlive#3175)'
    );
  return (
    'import { capyAlignFirstRow } from "./capy-array.mjs";\n' +
    code.replaceAll(ARRAY_RULE, 'capyAlignFirstRow(this)')
  );
}

/** The output files that still hold MathLive's unpatched array rule: a
 * MathLive module the transform missed (a new entry, a worker). */
export function unalignedArrays(bundle: Rollup.OutputBundle) {
  const decoder = new TextDecoder();
  return Object.values(bundle)
    .filter((file) => {
      if (file.type === 'chunk') return file.code.includes(ARRAY_RULE);
      if (!file.fileName.endsWith('.js')) return false;
      const { source } = file;
      return (
        typeof source === 'string' ? source : decoder.decode(source)
      ).includes(ARRAY_RULE);
    })
    .map((file) => file.fileName);
}

/** MathLive requests font filenames at runtime, so retain their package names.
 * Server-rendered notes also use MathLive's static stylesheet, served beside
 * them; it declares the same fonts. */
export function mathliveFonts(): Plugin {
  const directory = path.resolve('node_modules/mathlive/fonts');
  const fonts = new Map(
    readdirSync(directory)
      .filter((file) => file.endsWith('.woff2'))
      .map((file) => [
        `/mathlive/fonts/${file}`,
        readFileSync(path.join(directory, file)),
      ])
  );
  // MathLive quotes `font-display:"swap"`, which browsers ignore (text then
  // waits for the font), and points at `fonts/` relative to itself, which
  // breaks once the Worker inlines the sheet into a page.
  fonts.set(
    '/mathlive/mathlive-static.css',
    Buffer.from(
      readFileSync(
        path.resolve('node_modules/mathlive/mathlive-static.css'),
        'utf8'
      )
        .replaceAll('font-display:"swap"', 'font-display:swap')
        .replaceAll('url(fonts/', 'url(/mathlive/fonts/') +
        readFileSync(path.resolve('src/features/materials/mathBox.css'), 'utf8')
    )
  );
  return {
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const bytes = fonts.get(request.url?.split('?')[0] ?? '');
        if (!bytes) return next();
        response.setHeader(
          'Content-Type',
          request.url?.endsWith('.css') ? 'text/css' : 'font/woff2'
        );
        response.end(bytes);
      });
    },
    generateBundle(_, bundle) {
      // Fenced arrays would drop back to first-row alignment in production
      // only: the app's build and the site Worker's both stop here.
      const unaligned = unalignedArrays(bundle);
      if (unaligned.length)
        this.error(
          `MathLive's unpatched array rule ships in ${unaligned.join(', ')}; transform it in vite-mathlive.ts`
        );
      // The share renderer's server build carries no assets.
      if (this.environment.config.consumer === 'server') return;
      for (const [name, source] of fonts)
        this.emitFile({ fileName: name.slice(1), source, type: 'asset' });
    },
    name: 'mathlive',
    // Production and SSR ship single lines up to 312 KB long. Reuse the
    // pnpm patch's alignment rule without committing those lines twice.
    transform: { filter: { id: MINIFIED_MATHLIVE }, handler: alignArrays },
  };
}
