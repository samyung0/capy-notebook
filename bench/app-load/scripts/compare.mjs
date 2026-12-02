// Probe results side by side, one row per configuration and page: medians of
// when Clerk had loaded (its API's last byte), when /api/me answered, when
// the first page drew and when the page was usable.
//
//   node bench/app-load/scripts/compare.mjs [--max-dcl 3000] <label>=<result.json>[,<more.json>] …
//
// --max-dcl leaves out runs whose entry took longer than that to download
// and run (DOMContentLoaded): on a jittery link those are the network's bad
// minutes, whatever the configuration.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { 'max-dcl': { type: 'string' } },
});
const maxDcl = Number(values['max-dcl'] ?? Infinity);

const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

const rows = [];
for (const arg of positionals) {
  const [label, files] = arg.split('=');
  const runs = files
    .split(',')
    .flatMap((f) => JSON.parse(readFileSync(f, 'utf8')).runs)
    .filter((r) => r.nav.dcl <= maxDcl);
  for (const page of [...new Set(runs.map((r) => r.page))]) {
    const list = runs.filter((r) => r.page === page);
    const pick = (fn) => median(list.map(fn));
    const clerkApi = (r) => {
      const ends = r.requests.filter((q) => /\/v1\/(environment|client)$/.test(q.path)).map((q) => q.end);
      return ends.length ? Math.max(...ends) : null;
    };
    rows.push({
      clerkReady: pick(clerkApi),
      firstPage: pick((r) => r.marks.firstPage),
      label,
      me: pick((r) => r.requests.find((q) => q.path === '/api/me')?.end),
      n: list.length,
      page,
      usable: pick((r) => r.marks.usable),
      usableRuns: list.map((r) => r.marks.usable).join(' '),
    });
  }
}
console.log('| config | page | runs | Clerk loaded | /api/me | first page | usable | usable per run |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const r of rows.sort((a, b) => a.page.localeCompare(b.page)))
  console.log(`| ${r.label} | ${r.page} | ${r.n} | ${r.clerkReady} | ${r.me} | ${r.firstPage} | ${r.usable} | ${r.usableRuns} |`);
