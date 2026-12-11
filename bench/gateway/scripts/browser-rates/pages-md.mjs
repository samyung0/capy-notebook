// Per-page Markdown tables: each phase's count and its endpoints, class
// buckets tagged, plus the peak minute.
import { readFileSync } from 'node:fs';
import { peak } from './core.mjs';

const dir = process.env.DIR ?? 'results';
const order = process.argv.slice(2);
const short = (route) => route.replace(/^(\w+) \/api/, '$1 ');
for (const name of order) {
  const d = JSON.parse(readFileSync(`${dir}/${name}.json`, 'utf8'));
  const rows = d.rows
    .filter((r) => r.class !== 'exempt' && !(r.class === 'public' && r.method === 'GET'))
    .map((r) => ({ ...r }));
  for (const s of d.stream)
    rows.push({ at: s.at, class: 'general', phase: s.at <= d.marks.loadEnd ? 'load' : d.marks.idleEnd && s.at <= d.marks.idleEnd ? 'idle' : 'use', route: 'GET /api/stream (modelled)' });
  const list = (rs) => {
    const c = {};
    for (const r of rs) {
      const key = short(r.route) + (r.class !== 'general' ? ` [${r.class}]` : '');
      c[key] = (c[key] ?? 0) + 1;
    }
    return Object.entries(c)
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => (n > 1 ? `${k} ×${n}` : k))
      .join(', ');
  };
  const times = rows.map((r) => r.at);
  const pk = peak(times);
  const inPeak = rows.filter((r) => r.at >= pk.at && r.at < pk.at + 60_000);
  console.log(`#### ${name} (\`${d.url}\`)\n`);
  console.log('| Phase | Requests | Endpoints |');
  console.log('| --- | --- | --- |');
  for (const phase of ['load', 'idle', 'use']) {
    const rs = rows.filter((r) => r.phase === phase);
    if (phase === 'idle' && !d.marks.idleEnd) continue;
    const label = { idle: 'Next 60 s, no input', load: 'Load to idle', use: `Use (${Math.round((d.marks.useEnd - (d.marks.idleEnd ?? d.marks.loadEnd)) / 1000)} s)` }[phase];
    console.log(`| ${label} | ${rs.length} | ${list(rs) || '-'} |`);
  }
  console.log(`| Peak 60 s | ${pk.count} | ${list(inPeak)} |\n`);
}
