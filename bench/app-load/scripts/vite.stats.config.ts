import { writeFileSync } from 'node:fs';
import { defineConfig, mergeConfig, type Plugin } from 'vite';
// The editor benches' build: the app's, with any BetterOffice engine this
// checkout has not compiled built as an empty module. Office code never loads
// on the pages measured here.
import base from '../../editor/scripts/vite.cap.config';

/**
 * The app's production build plus a record of every chunk: its file, whether
 * a page loads it statically, the chunks it imports, each module's minified
 * length in it and the modules that import it. `bundle-report.mjs` reads the record to say what the
 * entry holds and why. Written to `STATS_OUT` (required).
 */
function chunkStats(out: string): Plugin {
  return {
    apply: 'build',
    generateBundle: {
      handler(_options, bundle) {
        const chunks = Object.values(bundle).flatMap((each) =>
          each.type === 'chunk'
            ? [
                {
                  css: [...(each.viteMetadata?.importedCss ?? [])],
                  dynamicImports: each.dynamicImports,
                  facade: each.facadeModuleId,
                  file: each.fileName,
                  imports: each.imports,
                  isDynamicEntry: each.isDynamicEntry,
                  isEntry: each.isEntry,
                  length: each.code.length,
                  modules: Object.fromEntries(
                    Object.entries(each.modules).map(([id, info]) => [
                      id,
                      info.renderedLength,
                    ])
                  ),
                },
              ]
            : []
        );
        // Who imports each module, statically and lazily, so a report can
        // trace why a module sits in the entry.
        const importers = Object.fromEntries(
          chunks.flatMap((chunk) =>
            Object.keys(chunk.modules).map((id) => {
              const info = this.getModuleInfo(id);
              return [
                id,
                {
                  dynamic: info?.dynamicImporters ?? [],
                  static: info?.importers ?? [],
                },
              ];
            })
          )
        );
        const assets = Object.values(bundle).flatMap((each) =>
          each.type === 'asset'
            ? [{ file: each.fileName, length: each.source.length }]
            : []
        );
        writeFileSync(out, JSON.stringify({ assets, chunks, importers }));
      },
      order: 'post',
    },
    name: 'chunk-stats',
  };
}

export default defineConfig(async (env) => {
  const out = process.env.STATS_OUT;
  if (!out) throw new Error('STATS_OUT names the stats file to write.');
  const app = await (typeof base === 'function' ? base(env) : base);
  return mergeConfig(app, { plugins: [chunkStats(out)] });
});
