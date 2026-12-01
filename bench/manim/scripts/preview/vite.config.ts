/**
 * The films preview's build: a standalone page that plays a CMV film in
 * Capy's own player (FilmView and FilmPlayer, the film worker and the
 * vendored ManimGX engine), for cmv-manim's `cmv-manimgx preview` and
 * `inspect` (https://github.com/samyung0/cmv-manim, which ships it under its
 * MIT license; Capy stays the source).
 *
 *   bunx vite build -c bench/manim/scripts/preview/vite.config.ts --outDir <folder>
 *
 * Served at a server's root: the engine frame and the engine load from
 * /films/ and /vendor/manimgx/<version>/, as in the app. Writes NOTICE with
 * the Capy commit it was built from.
 */
import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { MANIMGX_VERSION } from '../../../../src/features/films/engine';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
// English only, compiled apart from the app's messages so a running dev
// server's (src/i18n/paraglide, its locale strategy) is left alone
const MESSAGES = path.join(ROOT, 'node_modules/.cache/film-preview-paraglide');

/** The engine frame and the vendored engine, at their paths in the app. */
function engineFiles(): Plugin {
  const folders = ['films', `vendor/manimgx/${MANIMGX_VERSION}`];
  return {
    apply: 'build',
    generateBundle() {
      for (const folder of folders)
        for (const name of readdirSync(path.join(ROOT, 'public', folder)))
          this.emitFile({
            fileName: `${folder}/${name}`,
            source: readFileSync(path.join(ROOT, 'public', folder, name)),
            type: 'asset',
          });
      const commit = execSync('git rev-parse HEAD', { cwd: ROOT })
        .toString()
        .trim();
      const dirty = execSync('git status --porcelain', { cwd: ROOT })
        .toString()
        .trim();
      this.emitFile({
        fileName: 'NOTICE',
        source: [
          "Capy Notebook's film player, built as a standalone page.",
          '',
          `Built from Capy Notebook commit ${commit}${dirty ? ' (with uncommitted changes)' : ''}`,
          'by bench/manim/scripts/preview/vite.config.ts: src/features/films (FilmView,',
          'FilmPlayer, the film worker), the UI components they use, React and the',
          "Tailwind CSS they need. Capy Notebook is the source; cmv-manim releases this",
          "build under cmv-manim's MIT license.",
          '',
          `vendor/manimgx/${MANIMGX_VERSION}/ is ManimGX's web engine (MIT), built from`,
          'https://github.com/samyung0/manimgx (branch capy/players); its LICENSE and',
          'LICENSE-THIRD-PARTY are beside it.',
          '',
        ].join('\n'),
        type: 'asset',
      });
    },
    name: 'film-preview-engine',
  };
}

export default defineConfig({
  assetsInclude: ['**/*.wasm'],
  base: '/',
  build: { emptyOutDir: true, sourcemap: false },
  plugins: [
    react(),
    tailwindcss(),
    paraglideVitePlugin({
      outdir: MESSAGES,
      project: path.join(ROOT, 'project.inlang'),
      strategy: ['baseLocale'],
    }),
    engineFiles(),
  ],
  publicDir: false,
  resolve: {
    alias: [
      { find: '@paraglide', replacement: MESSAGES },
      { find: '@', replacement: path.join(ROOT, 'src') },
    ],
  },
  root: import.meta.dirname,
  worker: { format: 'es' },
});
