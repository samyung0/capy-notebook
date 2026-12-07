// Renamed files of the new deploy whose own references (static or dynamic
// imports, preload lists) name no other renamed file: their own content
// changed. Every other renamed file may be renamed only by what it names.
// Fetches the new deploy's files from UAT into <dir>, so run it while that
// deploy is live:
//   node roots.mjs <old deploy's probe.json> <new deploy's probe.json> <dir>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const [oldF, newF, dir] = process.argv.slice(2);
const names = (f) => new Set(JSON.parse(readFileSync(f, 'utf8')).runs.flatMap((r) => [...r.entryFiles, ...r.requests.map((q) => q.path)]).filter((p) => /^\/assets\/.*\.(js|css)$/.test(p)));
const oldSet = names(oldF), newSet = names(newF);
const renamed = [...newSet].filter((p) => !oldSet.has(p));
const refs = new Map();
for (const p of newSet) {
  const local = `${dir}/${p.split('/').pop()}`;
  if (!existsSync(local)) {
    const r = await fetch(`https://uat.capynotebook.com${p}`);
    writeFileSync(local, Buffer.from(await r.arrayBuffer()));
  }
  const text = readFileSync(local, 'utf8');
  const hit = new Set([...text.matchAll(/([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css))/g)].map((m) => `/assets/${m[1]}`));
  hit.delete(p);
  refs.set(p, [...hit].filter((x) => newSet.has(x)));
}
const R = new Set(renamed);
const roots = renamed.filter((p) => !refs.get(p).some((x) => R.has(x)));
const kb = (p) => Math.round(readFileSync(`${dir}/${p.split('/').pop()}`).length / 1024);
console.log(`renamed ${renamed.length} of ${newSet.size}; roots ${roots.length}:`);
for (const p of roots) console.log('  ', p, kb(p) + ' KB raw');
// How many renamed files reach each root through what they name.
const reach = (start) => { const seen = new Set(); const todo = [start]; while (todo.length) { const f = todo.pop(); if (seen.has(f)) continue; seen.add(f); todo.push(...refs.get(f).filter((x) => R.has(x))); } return seen; };
for (const root of roots) console.log('   ', root.split('/').pop(), 'reached from', renamed.filter((p) => reach(p).has(root)).length, 'renamed files');
