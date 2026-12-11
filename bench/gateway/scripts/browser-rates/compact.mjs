import { readFileSync } from 'node:fs';
import { peak, refused } from './core.mjs';
const short = (route) => route.replace(/^(\w+) \/api/, '$1 ');
for (const name of process.argv.slice(2)) {
  const d = JSON.parse(readFileSync(`${process.env.DIR ?? 'results'}/${name}.json`, 'utf8'));
  const rows = d.rows.filter((r) => r.class !== 'exempt' && !(r.class === 'public' && r.method === 'GET'));
  const st = d.stream.map((s) => ({ at: s.at, class: 'general', route: 'GET /api/stream (modelled)', phase: s.at <= d.marks.loadEnd ? 'load' : d.marks.idleEnd && s.at <= d.marks.idleEnd ? 'idle' : 'use' }));
  const all = [...rows, ...st];
  const use = all.filter((r) => r.phase === 'use');
  const c = {};
  for (const r of use) { const k = short(r.route) + (r.class !== 'general' ? ` [${r.class}]` : ''); c[k] = (c[k] ?? 0) + 1; }
  const top = Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(', ');
  const times = all.map((r) => r.at);
  const ph = (p) => all.filter((r) => r.phase === p).length;
  const classes = {};
  for (const r of all) if (r.class !== 'general') classes[r.class] = (classes[r.class] ?? 0) + 1;
  console.log(`| ${name} | ${ph('load')} | ${d.marks.idleEnd ? ph('idle') : '-'} | ${ph('use')} (${Math.round((d.marks.useEnd - (d.marks.idleEnd ?? d.marks.loadEnd)) / 1000)} s) | ${peak(times).count} | ${peak(times, 10000).count} | ${top} | ${Object.entries(classes).map(([k, n]) => `${k} ${n}`).join(', ') || '-'} |`);
}
