// The stages of each load in a probe.cjs result, and their medians per page:
//
//   node bench/app-load/scripts/summarize.mjs result.json [more.json …]
//
// html: the document's last byte. entry: the files index.html names, first
// start to last end. clerkJs: Clerk's script (its redirect included).
// clerkApi: Clerk's /v1/environment and /v1/client. routes: the first page's
// script and style files, from the first past the entry to the last started
// before `usable`. me: /api/me. The page's own reads: the canvas's read and its
// collaboration token, the To do list. firstPage/usable: probe.cjs's marks.
import { readFileSync } from 'node:fs';

const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

function stages(run) {
  const reqs = run.requests;
  const entry = new Set(run.entryFiles);
  const span = (rows) =>
    rows.length ? [Math.min(...rows.map((r) => r.start)), Math.max(...rows.map((r) => r.end))] : null;
  const kb = (rows) => Math.round(rows.reduce((a, r) => a + r.transfer, 0) / 1024);
  const usable = run.marks.usable ?? Infinity;
  const entryRows = reqs.filter((r) => entry.has(r.path));
  const clerkJs = reqs.filter((r) => r.path.includes('/clerk-js@'));
  const clerkApi = reqs.filter((r) => /\/v1\/(environment|client)$/.test(r.path));
  const me = reqs.find((r) => r.path === '/api/me');
  const routes = reqs.filter(
    (r) => r.path.startsWith('/assets/') && /\.(js|css)$/.test(r.path) && !entry.has(r.path) && r.start < usable
  );
  const fonts = reqs.filter((r) => r.path.endsWith('.woff2') && r.start < usable);
  const first = (re) => {
    const r = reqs.find((each) => re.test(each.path));
    return r ? [r.start, r.end] : null;
  };
  return {
    assetsBeforeUsable: { files: routes.length + entryRows.length + fonts.length, kb: kb([...entryRows, ...routes, ...fonts]) },
    clerkApi: span(clerkApi),
    clerkJs: span(clerkJs),
    canvasRead: first(/^\/api\/canvases\/mat_/),
    collabToken: first(/\/collaboration-token$/),
    todoRead: first(/^\/api\/todo$/),
    dcl: run.nav.dcl,
    entry: span(entryRows),
    entryKb: kb(entryRows),
    firstPage: run.marks.firstPage ?? null,
    html: run.nav.htmlEnd,
    longTaskMs: (run.longTasks ?? []).filter(([at]) => at < usable).reduce((a, [, d]) => a + d, 0),
    mainThreadMs: run.trace?.busyBeforeUsable ?? null,
    me: me ? [me.start, me.end] : null,
    routes: span(routes),
    routesKb: kb(routes),
    ttfb: run.nav.ttfb,
    usable: run.marks.usable ?? null,
  };
}

const runs = process.argv.slice(2).flatMap((file) => JSON.parse(readFileSync(file, 'utf8')).runs);
const fmt = (v) => (Array.isArray(v) ? `${v[0]}→${v[1]}` : String(v));
for (const kind of ['cold', 'warm']) {
  const byPage = new Map();
  for (const run of runs) {
    const r = kind === 'cold' ? run : run.warm;
    if (!r) continue;
    const list = byPage.get(run.page) ?? [];
    list.push(stages(r));
    byPage.set(run.page, list);
  }
  for (const [page, list] of byPage) {
    console.log(`\n### ${page}, ${kind} (${list.length} runs)`);
    const keys = Object.keys(list[0]);
    for (const key of keys) {
      const values = list.map((s) => s[key]);
      let med;
      if (Array.isArray(values.find((v) => v))) {
        med = [median(values.map((v) => v?.[0])), median(values.map((v) => v?.[1]))];
      } else if (typeof values[0] === 'object' && values[0] !== null) {
        med = Object.fromEntries(Object.keys(values[0]).map((k) => [k, median(values.map((v) => v[k]))]));
        med = JSON.stringify(med);
      } else med = median(values);
      console.log(`  ${key.padEnd(18)} median ${fmt(med).padEnd(14)} runs ${values.map((v) => (typeof v === 'object' && v && !Array.isArray(v) ? JSON.stringify(v) : fmt(v))).join(' | ')}`);
    }
  }
}

// --trace runs: main-thread compile and run time per script, median per page.
const traced = runs.filter((run) => run.trace);
const pages = [...new Set(traced.map((run) => run.page))];
for (const page of pages) {
  const list = traced.filter((run) => run.page === page);
  const files = new Map();
  for (const run of list)
    for (const f of run.trace.files) {
      const key = f.file.replace(/-[A-Za-z0-9_-]{8}\.(js|css)$/, '.$1');
      const row = files.get(key) ?? { compile: [], run: [] };
      row.compile.push(f.compile);
      row.run.push(f.run);
      files.set(key, row);
    }
  console.log(`\n### ${page}: main-thread time per script, ms (median of ${list.length} traced runs)`);
  const rows = [...files].map(([file, t]) => ({ compile: median(t.compile), file, run: median(t.run) }))
    .sort((a, b) => b.compile + b.run - (a.compile + a.run)).slice(0, 15);
  for (const r of rows) console.log(`  ${String(r.compile).padStart(5)} compile ${String(r.run).padStart(5)} run  ${r.file}`);
}
