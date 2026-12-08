import { readdirSync, readFileSync, type Stats } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv } from 'vite';
import { DEV_SHARE_LINK_SECRET } from './src/lib/shareLink';
import { summaryVitePlugin } from './src/summary/vite';
import { benchSourceSha } from './vite-bench-sha';
import { canvasFiles } from './vite-canvas-files';
import { clerkScript } from './vite-clerk-script';
import { embedFrame } from './vite-embed';
import { bucketOrigin, policyHeaders } from './vite-image-policy';
import { mathliveFonts } from './vite-mathlive';
import { officePrefetch } from './vite-office-prefetch';

const BETTEROFFICE_DOCX_SUBPATH = /^@betteroffice\/docx\/(.+)$/;
/** Modules the share renderer imports but never runs: components load them
 * in effects (a graph's drawing, graphPaint; a formula's outlines on export,
 * glyphOutlines and its font reader), on click or behind a context the
 * share page fills itself (AppEmbed), or open them on a press (the drawing
 * board). Its server build gets an empty module instead, keeping the site
 * Worker small. Matched on the import as written, relative or not. */
const BROWSER_ONLY =
  /^(katex|mathlive|mermaid|opentype\.js)$|\/(AppEmbed|DrawingBoardScreen|editorAssets|glyphOutlines|graphPaint|HtmlEmbedSourceDialog|MediaPreview|mermaidPresets)$/;
/** The markdown parser's entity decoder without a DOM. Under the `browser`
 * condition it decodes through a DOM element, which the markdown preview
 * worker (files/MarkdownPreview.worker.ts) does not have; Node's resolution
 * picks the entity-table entry, as the server's bundle does. Vite has no
 * per-worker condition, so the page's markdown import (paste, .docx) takes it
 * too: ~12 KB gzipped. Resolved along declared dependencies. */
const DECODE_ENTITIES = [
  '@platejs/markdown',
  'remark-parse',
  'mdast-util-from-markdown',
  'decode-named-character-reference',
].reduce((from, id) => createRequire(from).resolve(id), import.meta.filename);
/** BlockSuite's icon imports, which resolve to the app's table of replacements
 * (src/features/blocksuite/blocksuiteIcons.ts) in the vendored code and in ours. */
const BLOCKSUITE_ICONS = /^@blocksuite\/icons\/lit$/;
const DEV_ENV_FILE = /^deploy\/\.env(?:\.[^/]+)?$/;
/** MSW's entry points (src/main.tsx, src/share) and the dev-only drawing board's
 * route. A build without MSW never runs them, but Rollup loads every dynamic import,
 * dead code included, and loading the mocks emits their `?url` fixtures (Office files
 * up to 23 MB) into dist/, as the route would transform all of vendored BlockSuite: such
 * a build gets an empty module instead. The MSW benches' builds (VITE_BENCH_MSW)
 * keep them. */
const MSW_ENTRIES =
  /\/mocks\/(browser|collaboration)$|\/dev\/MockScenarioPanel$|\/routes\/DevDrawingBoard$/;
const BOARD_IMPORT = /'(@blocksuite\/affine\/[^']+)'/g;
const CSS_TS = /\.css\.ts$/;

/** The board's BlockSuite subpaths, which the dev server pre-bundles into one esbuild
 * bundle instead of serving ~2,000 vendored source files a request each (Q683). A
 * subpath left out would load as source beside a second copy of what the bundle holds,
 * so they're read from src/features/blocksuite at start; a new import needs a restart.
 * The bundle is cached, so an edit to vendor/blocksuite shows after `vite --force`;
 * src/features/blocksuite stays app source and hot reloads. Builds don't pre-bundle. */
function boardDeps() {
  const dir = path.resolve(import.meta.dirname, 'src/features/blocksuite');
  const ids = readdirSync(dir, { encoding: 'utf8', recursive: true })
    .filter((name) => name.endsWith('.ts'))
    .flatMap((name) =>
      [
        ...readFileSync(path.join(dir, name), 'utf8').matchAll(BOARD_IMPORT),
      ].map(([, id]) => id)
    );
  return [...new Set(ids)];
}
/** The board's route, which the canvas bench's production build keeps without MSW
 * (VITE_BENCH_ROUTES, bench:canvas). */
const BENCH_ROUTE = /\/routes\/DevDrawingBoard$/;

// Every component reads deploy/.env; see deploy/.env.example. The MSW benches
// build with an empty directory instead (CAPY_ENV_DIR), so a developer's keys
// (Sentry upload, telemetry) stay out of what they measure.
const ENV_DIR =
  process.env.CAPY_ENV_DIR ?? path.resolve(import.meta.dirname, 'deploy');
const WATCH_DIRECTORIES = [
  'src',
  'public',
  'messages',
  'project.inlang',
  'vendor/betteroffice/packages',
  'workers/site',
];

/** The origins an Office open connects to first, when the build knows them. */
function preconnects(env: Record<string, string>) {
  const origins: { crossorigin: boolean; href: string }[] = [];
  if (env.VITE_OFFICE_RUNTIME_ORIGIN)
    origins.push({
      crossorigin: false,
      href: new URL(env.VITE_OFFICE_RUNTIME_ORIGIN).origin,
    });
  const bucket = bucketOrigin(env);
  if (bucket) origins.push({ crossorigin: true, href: bucket });
  return origins;
}

export default defineConfig(({ command, isSsrBuild, mode }) => {
  const env = loadEnv(mode, ENV_DIR, '');
  // The MSW benches' switch: their production builds run the mocks (Epo
  // 2026-11-24, "Yes, production mode"). Every deploy pins it off
  // (scripts/env/config.py) and names its environment in VITE_APP_ENV.
  const benchMsw = env.VITE_BENCH_MSW === 'true';
  if (benchMsw) {
    if (env.VITE_APP_ENV === 'uat' || env.VITE_APP_ENV === 'production')
      throw new Error(
        `VITE_BENCH_MSW is the benches' switch; a ${env.VITE_APP_ENV} deploy never builds with it.`
      );
    // It never wins over another choice silently: dev mode has MSW already,
    // and VITE_USE_MSW=false asked for the real gateway.
    if (mode !== 'production' || env.VITE_USE_MSW === 'false')
      throw new Error(
        `VITE_BENCH_MSW builds in production mode without VITE_USE_MSW=false (mode ${mode}, VITE_USE_MSW ${env.VITE_USE_MSW ?? 'unset'}).`
      );
    // A bench build uploads no source maps and reports to no one.
    const telemetry = [
      'SENTRY_AUTH_TOKEN',
      'VITE_SENTRY_DSN',
      'VITE_POSTHOG_KEY',
    ].filter((key) => env[key]);
    if (telemetry.length)
      throw new Error(
        `VITE_BENCH_MSW builds without telemetry; unset ${telemetry.join(', ')}.`
      );
  }
  // Match src/api/auth.ts: MSW is on in development unless explicitly disabled,
  // and in a build only with the benches' switch.
  const useMsw =
    benchMsw || (env.VITE_USE_MSW !== 'false' && mode === 'development');
  // Match src/router.ts: the board's route in a build, for bench:canvas only.
  const benchRoutes = env.VITE_BENCH_ROUTES === 'true';
  // Caddy terminates local HTTPS; plain pnpm dev keeps the localhost lane.
  const serveLocalUat = mode === 'local-uat';
  const devHost = 'local.uat.capynotebook.com';
  if (
    serveLocalUat &&
    (env.VITE_USE_MSW !== 'false' ||
      env.VITE_API_URL !== 'https://uat-api.capynotebook.com' ||
      !env.VITE_CLERK_PUBLISHABLE_KEY?.startsWith('pk_live_') ||
      Buffer.from(
        env.VITE_CLERK_PUBLISHABLE_KEY.slice(8),
        'base64'
      ).toString() !== 'clerk.uat.capynotebook.com$')
  ) {
    throw new Error(
      'dev:uat requires VITE_USE_MSW=false, VITE_API_URL=https://uat-api.capynotebook.com and the UAT Clerk pk_live key in deploy/.env.'
    );
  }
  // Maps are generated only when they will be uploaded and then deleted, so a
  // released bundle ships none and a local build pays nothing for them.
  // Without them every browser stack trace in Sentry is minified.
  const uploadSourceMaps = Boolean(env.SENTRY_AUTH_TOKEN);
  // `vite build --ssr` builds the site Worker's share page renderer
  // (src/share/server.tsx) into dist/_ssr, which public/.assetsignore keeps
  // out of the static assets and wrangler.jsonc aliases as capy-share-render.
  const ssrBuild = isSsrBuild
    ? {
        copyPublicDir: false,
        emptyOutDir: false,
        minify: true,
        outDir: 'dist/_ssr',
        rollupOptions: {
          input: path.resolve(import.meta.dirname, 'src/share/server.tsx'),
          // Lazy imports stay their own chunks: the Worker's bundler then
          // runs them only when imported, which a server render never does
          // (the app's embed editor, the asset resolve, the media preview).
          // Inlined, every one of them ran on each isolate's first render
          // (ssr.target webworker inlines them unless told not to).
          output: {
            chunkFileNames: 'chunks/[name]-[hash].js',
            entryFileNames: 'server.js',
            inlineDynamicImports: false,
          },
        },
      }
    : undefined;
  // `CAPY_BUILD=board-render vite build` builds the question canvas picture
  // service's page alone (board-render.html, board-render/Dockerfile): the
  // board and its picture code, with the app's own resolution and plugins.
  const boardRenderBuild =
    process.env.CAPY_BUILD === 'board-render'
      ? {
          outDir: 'dist-board-render',
          rollupOptions: {
            input: path.resolve(import.meta.dirname, 'board-render.html'),
          },
        }
      : undefined;
  return {
    assetsInclude: ['**/*.wasm'],
    build: ssrBuild ??
      boardRenderBuild ?? {
        rollupOptions: {
          input: {
            main: path.resolve(import.meta.dirname, 'index.html'),
            officeRuntime: path.resolve(
              import.meta.dirname,
              'office-runtime.html'
            ),
            share: path.resolve(import.meta.dirname, 'share.html'),
            summary: path.resolve(import.meta.dirname, 'summary.html'),
          },
          // Folds chunks under 1 KB (mostly one translation message each) into
          // a chunk loaded with them wherever they load, so a page asks for far
          // fewer files (Q908). Larger thresholds fold whole small pages into
          // the entry, which every page loads.
          output: { experimentalMinChunkSize: 1000 },
        },
        sourcemap: uploadSourceMaps ? 'hidden' : false,
      },
    // Keep the seeded test server from invalidating a running developer server.
    cacheDir:
      env.VITE_E2E_EDITOR_SEED === 'true'
        ? 'node_modules/.vite-editor-e2e'
        : undefined,
    envDir: ENV_DIR,
    // BlockSuite uses standard decorators with `accessor` fields, which
    // Rollup cannot parse: esbuild must lower them while transforming.
    esbuild: { target: 'es2022' },
    optimizeDeps: {
      esbuildOptions: {
        plugins: [
          {
            // The pre-bundle's `.css.ts` files, out of the vanilla-extract plugin's
            // reach: each gets the file scope that plugin adds, and its styles
            // register in the browser as the module runs.
            name: 'vanilla-extract-file-scope',
            setup(build) {
              build.onLoad({ filter: CSS_TS }, ({ path: file }) => ({
                contents: [
                  "import { endFileScope, setFileScope } from '@vanilla-extract/css/fileScope';",
                  `setFileScope(${JSON.stringify(
                    path
                      .relative(import.meta.dirname, file)
                      .split(path.sep)
                      .join('/')
                  )}, 'blocksuite');`,
                  readFileSync(file, 'utf8'),
                  'endFileScope();',
                ].join('\n'),
                loader: 'ts',
              }));
            },
          },
        ],
        // As `esbuild` above, for BlockSuite's decorators.
        target: 'es2022',
      },
      // '@betteroffice/docx-react' stays scanned: it imports
      // @radix-ui/react-select, which only the fork installs, and finding that
      // on the first DOCX edit re-optimizes and reloads every open page.
      exclude: [
        '@betteroffice/docx',
        '@betteroffice/docx/viewer',
        '@betteroffice/pptx',
        '@betteroffice/pptx/editor',
        '@betteroffice/pptx/viewer',
        '@betteroffice/pptx-react',
        '@betteroffice/pptx-react/presentation',
        '@betteroffice/xlsx',
        '@betteroffice/xlsx/collaboration',
        '@betteroffice/xlsx/editor',
        '@betteroffice/xlsx/viewer',
        '@betteroffice/xlsx-react',
        // The film worker's zstd finds its wasm next to its own module.
        '@bokuweb/zstd-wasm',
      ],
      // Worker imports (the export worker's, the Mermaid worker's linkedom
      // and mermaid) are outside the initial crawl. Discovering these on the
      // first Word export or diagram otherwise reloads every open development
      // page.
      include: [
        'buffer',
        'katex',
        'linkedom/worker',
        'mermaid',
        'pdfjs-dist/legacy/build/pdf.mjs',
        ...boardDeps(),
      ],
    },
    plugins: [
      isSsrBuild && {
        enforce: 'pre' as const,
        load: (id: string) =>
          id === '\0browser-only' ? 'export default undefined;' : undefined,
        name: 'share-render-browser-only',
        resolveId: (id: string) =>
          BROWSER_ONLY.test(id) ? '\0browser-only' : undefined,
      },
      command === 'build' &&
        !useMsw && {
          enforce: 'pre' as const,
          load: (id: string) =>
            id === '\0no-mocks' ? 'export {};' : undefined,
          name: 'no-mocks-in-builds',
          resolveId: (id: string) =>
            MSW_ENTRIES.test(id) && !(benchRoutes && BENCH_ROUTE.test(id))
              ? '\0no-mocks'
              : undefined,
        },
      // The build's release (RELEASE_SHA, the deployed commit) in the pages'
      // `capy-release` meta, where the app reads it (src/lib/release.ts).
      // Not a VITE_ variable: Vite writes the whole `import.meta.env` into
      // every chunk that reads it as an object (zustand's devtools does), and
      // a release there renamed those chunks and their importers on each
      // deploy (bench/app-load, 2026-12-06). Empty without one (dev, MSW).
      {
        name: 'release-meta',
        transformIndexHtml: (html: string) =>
          html.replaceAll('%RELEASE_SHA%', env.RELEASE_SHA ?? ''),
      },
      // The release an open tab compares with its own when it regains focus
      // (src/lib/appRelease.ts); public/_headers serves it uncached.
      !isSsrBuild && {
        apply: 'build' as const,
        generateBundle() {
          if (env.RELEASE_SHA)
            this.emitFile({
              fileName: 'release.txt',
              source: env.RELEASE_SHA,
              type: 'asset',
            });
        },
        name: 'release-file',
      },
      // clerk-js starts with the document for a visitor with a session.
      !isSsrBuild &&
        !useMsw &&
        clerkScript(env.VITE_CLERK_PUBLISHABLE_KEY || undefined),
      // The Office open's connections start while the app boots: the
      // runtime's origin (its frame, with credentials) and the bucket (the
      // source bytes, fetched without). Only the app page opens files.
      !isSsrBuild && {
        name: 'office-preconnect',
        transformIndexHtml: (
          _html: string,
          { path: page }: { path: string }
        ) =>
          page === '/index.html'
            ? preconnects(env).map(({ crossorigin, href }) => ({
                attrs: {
                  href,
                  rel: 'preconnect',
                  ...(crossorigin && { crossorigin: '' }),
                },
                injectTo: 'head' as const,
                tag: 'link',
              }))
            : [],
      },
      // The Office frame's files, which the app fetches before a file opens.
      !isSsrBuild && officePrefetch(),
      react(),
      benchSourceSha(benchMsw),
      !isSsrBuild && canvasFiles(),
      mathliveFonts(),
      embedFrame(env.VITE_EMBED_ORIGIN),
      // The site's served headers, which the picture service's page has none of.
      !boardRenderBuild && policyHeaders(env),
      tailwindcss(),
      summaryVitePlugin(
        env.VITE_API_URL || 'http://localhost:8080',
        serveLocalUat
          ? `https://${devHost}`
          : `http://localhost:${Number.parseInt(env.VITE_PORT, 10) || 5173}`,
        useMsw,
        // MSW signs its mock links with the dev secret (src/mocks/db.ts).
        useMsw || !env.SHARE_LINK_SECRET
          ? DEV_SHARE_LINK_SECRET
          : env.SHARE_LINK_SECRET
      ),
      paraglideVitePlugin({
        outdir: './src/i18n/paraglide',
        project: './project.inlang',
        strategy: ['localStorage', 'preferredLanguage', 'baseLocale'],
      }),
      uploadSourceMaps &&
        !isSsrBuild &&
        sentryVitePlugin({
          authToken: env.SENTRY_AUTH_TOKEN,
          org: env.SENTRY_ORG,
          project: env.SENTRY_PROJECT,
          // Not written into every chunk (the default): it renamed every file
          // on each deploy. Sentry.init names the release (src/lib/release.ts).
          release: { inject: false, name: env.RELEASE_SHA },
          sourcemaps: { filesToDeleteAfterUpload: ['./dist/**/*.map'] },
          // The EU region has its own API host; the US default silently
          // uploads nothing an EU organization can resolve.
          url: env.SENTRY_URL,
        }),
    ],
    resolve: {
      // Subpath entries must precede package roots. Vite matches string aliases
      // by prefix, so an object sorted by a formatter turns `/viewer` into
      // `index.ts/viewer`.
      alias: [
        {
          find: 'decode-named-character-reference',
          replacement: DECODE_ENTITIES,
        },
        {
          find: BLOCKSUITE_ICONS,
          replacement: path.resolve(
            import.meta.dirname,
            './src/features/blocksuite/blocksuiteIcons.ts'
          ),
        },
        ...(useMsw
          ? [
              {
                find: '@/features/auth/clerkHooks',
                replacement: path.resolve(
                  import.meta.dirname,
                  './src/mocks/auth.tsx'
                ),
              },
            ]
          : []),
        {
          find: '@betteroffice/docx-react',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/docx-react/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/docx-i18n',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/docx-i18n/src/index.ts'
          ),
        },
        {
          find: BETTEROFFICE_DOCX_SUBPATH,
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/docx/src/$1'
          ),
        },
        {
          find: '@betteroffice/docx',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/docx/src/core.ts'
          ),
        },
        // Before the package itself, which would take its subpath: DOCX's
        // page and engine worker open sliced faces through it.
        {
          find: '@betteroffice/fonts/progressive',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/fonts/src/progressive-entry.ts'
          ),
        },
        {
          find: '@betteroffice/fonts',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/fonts/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/fonts-cjk',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/fonts-cjk/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/fonts-intl',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/fonts-intl/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/fonts-latin',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/fonts-latin/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/pptx/editor',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx/src/editor.ts'
          ),
        },
        {
          find: '@betteroffice/pptx/viewer',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx/src/viewer.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx/collaboration',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx/src/collaboration/index.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx/editor',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx/src/editor.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx/viewer',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx/src/viewer.ts'
          ),
        },
        {
          find: '@betteroffice/pptx-react/presentation',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx-react/src/presentation.ts'
          ),
        },
        {
          find: '@betteroffice/pptx-react',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx-react/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/pptx-i18n',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx-i18n/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/pptx',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/pptx/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx-react',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx-react/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx-i18n',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx-i18n/src/index.ts'
          ),
        },
        {
          find: '@betteroffice/xlsx',
          replacement: path.resolve(
            import.meta.dirname,
            './vendor/betteroffice/packages/xlsx/src/index.ts'
          ),
        },
        {
          find: 'capy-share-render',
          replacement: path.resolve(
            import.meta.dirname,
            './src/share/server.tsx'
          ),
        },
        {
          find: '@paraglide',
          replacement: path.resolve(
            import.meta.dirname,
            './src/i18n/paraglide'
          ),
        },
        {
          find: '@',
          replacement: path.resolve(import.meta.dirname, './src'),
        },
      ],
    },
    server: {
      // Tunnels give phones an HTTPS origin, which MSW's service worker needs:
      // quick tunnels (cloudflared tunnel --url) or a developer's named one
      // (dev-<name>.capynotebook.com).
      allowedHosts: serveLocalUat
        ? [devHost]
        : ['.trycloudflare.com', '.capynotebook.com'],
      // DEV_HMR=off stops pushed updates and reloads while files keep
      // changing (e.g. agents editing); a manual refresh still serves the
      // latest code. Vite has no CLI flag for this.
      hmr:
        env.DEV_HMR === 'off'
          ? false
          : serveLocalUat
            ? { clientPort: 443, host: devHost, protocol: 'wss' }
            : undefined,
      host: serveLocalUat ? '127.0.0.1' : true,
      // Agents start dev servers for tests and benches; only a developer's own
      // terminal opens a browser tab.
      open: !serveLocalUat && !env.CLAUDECODE,
      port: serveLocalUat ? 5173 : Number.parseInt(env.VITE_PORT, 10) || 5173,
      // Only proxy when hitting the real Go gateway. With MSW on, the service
      // worker normally intercepts /api in the browser — but during HMR / SW
      // updates a request can briefly leak to Vite. If the proxy is still
      // pointed at a down backend, that shows up as noisy ECONNREFUSED
      // (often /api/notifications or its notification stream).
      proxy: useMsw
        ? undefined
        : {
            '/api': {
              changeOrigin: true,
              // Forward E2E identity headers used by Playwright actor fixtures.
              configure: (proxy) => {
                proxy.on('proxyReq', (proxyReq, req) => {
                  const user = req.headers['x-e2e-user-id'];
                  const secret = req.headers['x-e2e-secret'];
                  if (typeof user === 'string')
                    proxyReq.setHeader('X-E2E-User-Id', user);
                  if (typeof secret === 'string')
                    proxyReq.setHeader('X-E2E-Secret', secret);
                });
              },
              target: env.VITE_API_URL || 'http://localhost:8080',
            },
          },
      strictPort: serveLocalUat,
      // Plate is lazily imported behind a Suspense boundary, so nothing pulls
      // it until a note is opened and the transform then runs as a serial
      // import waterfall. Transforming it up front costs a few seconds of
      // start-up and saves ~10s on the first note opened — which under
      // Playwright is the difference between passing and timing out.
      warmup: { clientFiles: ['./src/features/notes/NoteEditor.tsx'] },
      watch: {
        // chokidar hands the predicate a second `stats` argument that its
        // anymatch type does not declare, so it stays optional here.
        ignored: (file: string, stats?: Stats) => {
          const relative = path
            .relative(import.meta.dirname, file)
            .split(path.sep)
            .join('/');
          // Keep ancestors traversable and root config/HTML files watchable.
          if (!relative || relative.startsWith('../')) return false;
          if (!relative.includes('/') && !stats?.isDirectory()) return false;
          if (relative === 'deploy' || DEV_ENV_FILE.test(relative))
            return false;
          return !WATCH_DIRECTORIES.some(
            (directory) =>
              relative === directory ||
              relative.startsWith(`${directory}/`) ||
              directory.startsWith(`${relative}/`)
          );
        },
      },
    },
    // The Worker has no Node built-ins or packages at runtime: bundle all.
    ssr: isSsrBuild ? { noExternal: true, target: 'webworker' } : undefined,
    // The source-analysis worker imports PDF.js's own worker URL. ES workers
    // support that nested module split; Vite's IIFE worker output does not.
    worker: { format: 'es' },
  };
});
