// What a page's first load downloads before any route runs: the files
// index.html names (the entry and its static imports) and what each holds,
// grouped by package or source folder, from the chunk record that
// vite.stats.config.ts writes. With --route, the static closure of a lazy
// route's chunk past the entry's (what opening that page adds).
//
//   node bench/app-load/scripts/bundle-report.mjs <stats.json> <dist> \
//     [--route src/routes/Canvas.tsx] [--top 40] [--json out.json]
//
// Sizes per file: raw, and brotli at quality 5 (close to what Cloudflare
// serves) and 11. Per module group: Rollup's rendered length (after tree
// shaking, before minifying, so comments count) scaled by how much esbuild's
// minifier shrinks that module's source: an estimate of its minified bytes.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { brotliCompressSync, constants } from 'node:zlib';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: 'string' },
    route: { multiple: true, type: 'string' },
    top: { default: '40', type: 'string' },
  },
});
const [statsFile, dist] = positionals;
if (!(statsFile && dist)) throw new Error('usage: bundle-report.mjs <stats.json> <dist>');
const { assets, chunks } = JSON.parse(readFileSync(statsFile, 'utf8'));
// Vite's own esbuild.
const { transformSync } = createRequire(createRequire(import.meta.url).resolve('vite'))('esbuild');

/** How much minifying shrinks a module's source (1 when it can't be read). */
const LOADERS = { '.cjs': 'js', '.js': 'js', '.jsx': 'jsx', '.mjs': 'js', '.ts': 'ts', '.tsx': 'tsx' };
function minifyRatio(id) {
  const file = id.replace(/^\0/, '').split('?')[0];
  const loader = LOADERS[path.extname(file)];
  if (!loader) return 1;
  try {
    const source = readFileSync(file, 'utf8');
    if (!source.length) return 1;
    return transformSync(source, { loader, minify: true }).code.length / source.length;
  } catch {
    return 1;
  }
}
const byFile = new Map(chunks.map((c) => [c.file, c]));

const br = (file, quality) =>
  brotliCompressSync(readFileSync(path.join(dist, file)), {
    params: { [constants.BROTLI_PARAM_QUALITY]: quality },
  }).length;

/** `file` and every chunk it imports statically, with their stylesheets. */
function closure(files, seen = new Set()) {
  for (const file of files) {
    if (seen.has(file)) continue;
    seen.add(file);
    const chunk = byFile.get(file);
    if (!chunk) continue;
    for (const css of chunk.css) seen.add(css);
    closure(chunk.imports, seen);
  }
  return seen;
}

/** The group a module counts under: its npm package (pnpm's store path
 * included) or its first two source folders. */
function groupOf(id) {
  const clean = id.replace(/^\0/, '').split('?')[0];
  const pkg = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/.exec(clean);
  if (pkg) return pkg[1];
  const rel = clean.includes('/vendor/')
    ? clean.slice(clean.indexOf('/vendor/') + 1)
    : clean.includes('/src/')
      ? clean.slice(clean.indexOf('/src/') + 1)
      : clean;
  return rel.split('/').slice(0, 3).join('/');
}

function describe(files, label) {
  const list = [...files];
  const rows = list.map((file) => {
    const chunk = byFile.get(file);
    const asset = assets.find((a) => a.file === file);
    const raw = chunk ? Buffer.byteLength(readFileSync(path.join(dist, file))) : (asset?.length ?? 0);
    return { br11: br(file, 11), br5: br(file, 5), file, raw };
  });
  const groups = new Map();
  for (const file of list) {
    const chunk = byFile.get(file);
    if (!chunk) continue;
    for (const [id, length] of Object.entries(chunk.modules)) {
      const key = groupOf(id);
      const g = groups.get(key) ?? { length: 0, modules: 0 };
      g.length += length * Math.min(1, minifyRatio(id));
      g.modules += 1;
      groups.set(key, g);
    }
  }
  const sum = (key) => rows.reduce((a, r) => a + r[key], 0);
  const top = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, Number(values.top))
    .map(([group, g]) => ({ group, kb: +(g.length / 1024).toFixed(1), modules: g.modules }));
  console.log(`\n## ${label}: ${rows.length} files, raw ${(sum('raw') / 1024).toFixed(0)} KB, br5 ${(sum('br5') / 1024).toFixed(0)} KB, br11 ${(sum('br11') / 1024).toFixed(0)} KB`);
  console.log('\nFiles (largest first):');
  for (const r of rows.sort((a, b) => b.raw - a.raw))
    console.log(`  ${r.file.padEnd(52)} raw ${(r.raw / 1024).toFixed(1).padStart(7)}  br5 ${(r.br5 / 1024).toFixed(1).padStart(6)}  br11 ${(r.br11 / 1024).toFixed(1).padStart(6)}`);
  console.log('\nModules by group (estimated minified KB, modules):');
  for (const t of top) console.log(`  ${String(t.kb).padStart(7)}  ${String(t.modules).padStart(4)}  ${t.group}`);
  return { files: rows, groups: top, label };
}

const entry = chunks.find((c) => c.isEntry && c.facade?.endsWith('/index.html'));
if (!entry) throw new Error('no chunk for index.html');
const entryFiles = closure([entry.file]);
const report = [describe(entryFiles, 'Entry (index.html)')];
for (const route of values.route ?? []) {
  const chunk = chunks.find((c) => c.facade?.endsWith(route));
  if (!chunk) throw new Error(`no chunk for ${route}`);
  const extra = [...closure([chunk.file])].filter((f) => !entryFiles.has(f));
  report.push(describe(extra, `${route} past the entry`));
}
if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 1));
