// What the Office frame downloads before its script runs, and which of it the
// frame's own module graph needs: node frame-boot.mjs stats.json [dist]
import { readFileSync, existsSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
const [statsFile, dist] = process.argv.slice(2);
const stats = JSON.parse(readFileSync(statsFile, 'utf8'));
const byFile = new Map(stats.chunks.map((c) => [c.file, c]));
const entry = stats.chunks.find((c) => c.isEntry && c.facade?.endsWith('office-runtime.html'));
const seen = new Map();
const visit = (c) => { if (seen.has(c.file)) return; seen.set(c.file, c); c.imports.forEach((f) => visit(byFile.get(f))); };
visit(entry);
const br = (file) => {
  if (!dist || !existsSync(`${dist}/${file}`)) return '';
  return brotliCompressSync(readFileSync(`${dist}/${file}`), { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
};
// Static reachability from the frame's entry module, over importer edges.
const root = Object.keys(stats.importers).find((id) => id.endsWith('src/office-runtime/main.tsx'));
const needed = new Map();
const reach = (id, stack = new Set()) => {
  if (needed.has(id)) return needed.get(id);
  if (id === root || id.endsWith('office-runtime.html')) return true;
  if (stack.has(id)) return false;
  stack.add(id);
  const ok = (stats.importers[id]?.static ?? []).some((up) => reach(up, stack));
  stack.delete(id);
  needed.set(id, ok);
  return ok;
};
const group = (id) => {
  const nm = id.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
  if (nm) return nm[1];
  const p = id.replace(/^.*?\/(src|vendor)\//, '$1/');
  return p.replace(/\/[^/]+$/, '/');
};
for (const c of seen.values()) {
  const mods = Object.entries(c.modules);
  const total = mods.reduce((s, [, n]) => s + n, 0);
  const unneeded = mods.filter(([id]) => !reach(id));
  const waste = unneeded.reduce((s, [, n]) => s + n, 0);
  console.log(`${c.file}  ${c.length} raw, br11 ${br(c.file)}; modules ${mods.length}, not reachable from the frame: ${unneeded.length} (${waste} B)`);
  if (c.length > 20000) {
    const groups = new Map();
    for (const [id, n] of mods) {
      const k = (reach(id) ? '  frame ' : '  OTHER ') + group(id);
      groups.set(k, (groups.get(k) ?? 0) + n);
    }
    [...groups].sort((a, b) => b[1] - a[1]).slice(0, 30).forEach(([k, n]) => console.log(`${String(n).padStart(8)} ${k}`));
  }
}
