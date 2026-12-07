// Asset names two deploys' probe runs loaded: per page, the entry and the
// rest, how many of the new deploy's files the old one served by the same name.
//   node renames.mjs <old deploy's probe.json> <new deploy's probe.json>
import { readFileSync } from 'node:fs';
const [oldF, newF] = process.argv.slice(2);
const load = (f) => JSON.parse(readFileSync(f, 'utf8')).runs;
const files = (runs, page) => {
  const all = new Map(); const entry = new Set();
  for (const r of runs.filter((x) => x.page === page)) {
    r.entryFiles.forEach((e) => entry.add(e));
    for (const q of r.requests) if (q.path.startsWith('/assets/') && /\.(js|css|wasm)$/.test(q.path)) all.set(q.path, Math.max(all.get(q.path) ?? 0, q.transfer));
  }
  return { all, entry };
};
const stem = (p) => p.replace(/^\/assets\//, '').replace(/-[A-Za-z0-9_-]{8}(\.\w+)$/, '$1');
for (const page of ['canvas', 'todo']) {
  const o = files(load(oldF), page), n = files(load(newF), page);
  const oldNames = new Set([...o.all.keys()]);
  for (const [label, set] of [['entry', [...n.entry]], ['past the entry', [...n.all.keys()].filter((p) => !n.entry.has(p))]]) {
    const kept = set.filter((p) => oldNames.has(p));
    const renamed = set.filter((p) => !oldNames.has(p));
    const kb = (xs) => Math.round(xs.reduce((s, p) => s + (n.all.get(p) ?? 0), 0) / 1024);
    console.log(`${page} ${label}: kept ${kept.length} of ${set.length} (${kb(kept)} of ${kb(set)} KB); renamed: ${renamed.map(stem).sort().join(' ')}`);
  }
}
