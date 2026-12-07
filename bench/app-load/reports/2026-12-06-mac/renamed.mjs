import { readFileSync, readdirSync } from 'node:fs';
import { brotliCompressSync, constants } from 'node:zlib';
const [dist, otherNames, statsFile] = process.argv.slice(2);
const other = new Set(readFileSync(otherNames, 'utf8').split('\n'));
const br = (f) => brotliCompressSync(readFileSync(`${dist}/assets/${f}`), { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }).length;
const html = readFileSync(`${dist}/index.html`, 'utf8');
const entry = [...html.matchAll(/\/assets\/([^"]+\.(?:js|css))/g)].map((m) => m[1]);
// The entry's static closure, as the stats record it.
const stats = JSON.parse(readFileSync(statsFile, 'utf8'));
const byFile = new Map(stats.chunks.map((c) => [c.file.replace('assets/', ''), c]));
const closure = (start) => { const seen = new Set(); const todo = [...start]; while (todo.length) { const f = todo.pop(); if (seen.has(f)) continue; seen.add(f); const c = byFile.get(f); if (c) todo.push(...c.imports.map((i) => i.replace('assets/', '')), ...c.css.map((i) => i.replace('assets/', ''))); } return seen; };
const entrySet = closure(entry);
const canvas = stats.chunks.find((c) => c.facade?.endsWith('src/routes/Canvas.tsx'));
const canvasSet = [...closure([canvas.file.replace('assets/', '')])].filter((f) => !entrySet.has(f));
const sum = (files) => { let n = 0, renamed = 0, kb = 0, rkb = 0; for (const f of files) { if (!/\.(js|css)$/.test(f)) continue; const b = br(f); n++; kb += b; if (!other.has(f)) { renamed++; rkb += b; } } return `${renamed}/${n} files renamed, ${Math.round(rkb / 1024)} of ${Math.round(kb / 1024)} KB br5`; };
console.log('entry:', sum(entrySet));
console.log('canvas page past the entry:', sum(canvasSet));
console.log('all scripts and styles:', sum(readdirSync(`${dist}/assets`)));
