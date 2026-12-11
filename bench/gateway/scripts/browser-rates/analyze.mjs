// Tabulates run.mjs results: per page, requests by phase, the modelled event
// stream, the peak 60 s window and its main endpoints, and what each
// candidate general limit would refuse.
import { readdirSync, readFileSync } from 'node:fs';
import { peak, refused } from './core.mjs';

const dir = process.argv[2] ?? 'results';
const LIMITS = [60, 120, 180, 300];
const files = readdirSync(dir).filter((f) => f.endsWith('.json'));

/** Every request the general bucket counts: all of /api/* but share reads
 * (their own bucket) and internal routes; class buckets come on top. */
function timeline(d) {
  const rows = d.rows
    .filter((r) => r.class !== 'exempt' && !(r.class === 'public' && r.method === 'GET'))
    .map((r) => ({ at: r.at, route: r.route, class: r.class, phase: r.phase }));
  for (const s of d.stream)
    rows.push({ at: s.at, class: 'general', phase: phaseAt(d, s.at), route: 'GET /api/stream (modelled)' });
  return rows.sort((a, b) => a.at - b.at);
}
function phaseAt(d, at) {
  if (at <= d.marks.loadEnd) return 'load';
  if (d.marks.idleEnd && at <= d.marks.idleEnd) return 'idle';
  return 'use';
}

const summary = [];
for (const f of files.sort()) {
  const d = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
  const rows = timeline(d);
  const byPhase = (p) => rows.filter((r) => r.phase === p).length;
  const times = rows.map((r) => r.at);
  const pk = peak(times);
  const inPeak = rows.filter((r) => r.at >= pk.at && r.at < pk.at + 60_000);
  const top = {};
  for (const r of inPeak) top[r.route] = (top[r.route] ?? 0) + 1;
  const classes = {};
  for (const r of rows) if (r.class !== 'general') classes[r.class] = (classes[r.class] ?? 0) + 1;
  const pk10 = peak(times, 10_000);
  summary.push({
    classes,
    errors: d.errors.length,
    idle: d.marks.idleEnd ? byPhase('idle') : null,
    load: byPhase('load'),
    loadMs: d.marks.loadEnd,
    misses: d.misses,
    name: d.name,
    peak: pk.count,
    peak10: pk10.count,
    refusals: Object.fromEntries(LIMITS.map((l) => [l, refused(times, l)])),
    stream: d.stream.length,
    streamMatched: d.stream.reduce((n, s) => n + s.matched.length, 0),
    top: Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 6),
    total: rows.length,
    use: byPhase('use'),
    useMs: d.marks.useEnd - (d.marks.idleEnd ?? d.marks.loadEnd),
  });
}

console.log('| Page | Load | Idle 60 s | Use (s) | Stream connects | Peak / 60 s | Peak / 10 s | Total | Main endpoints in the peak minute |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
for (const s of summary)
  console.log(
    `| ${s.name} | ${s.load} | ${s.idle ?? '-'} | ${s.use} (${Math.round(s.useMs / 1000)}) | ${s.stream} | ${s.peak} | ${s.peak10} | ${s.total} | ${s.top.map(([r, n]) => `${r.replace(/^(\w+) \/api/, '$1 ')} ${n}`).join(', ')} |`
  );
console.log();
console.log('| Page | ' + LIMITS.map((l) => `${l}/min refuses`).join(' | ') + ' | Class buckets used |');
console.log('| --- | ' + LIMITS.map(() => '---').join(' | ') + ' | --- |');
for (const s of summary)
  console.log(
    `| ${s.name} | ${LIMITS.map((l) => s.refusals[l]).join(' | ')} | ${Object.entries(s.classes).map(([c, n]) => `${c} ${n}`).join(', ') || '-'} |`
  );
console.log();
for (const s of summary) if (s.misses.length || s.errors) console.log(`- ${s.name}: misses ${s.misses.join('; ')}; errors ${s.errors}`);
