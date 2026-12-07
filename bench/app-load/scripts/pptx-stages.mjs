// The stages of each PPTX open in pptx-open.cjs results, ms from t0, and
// their medians:
//   node bench/app-load/scripts/pptx-stages.mjs result.json [more.json …]
// fileLoading: the app's "Loading preview". frameMade/skeletonOn: the Office
// frame added and the stage's skeleton under it. base: the file's bytes in.
// frameBoot: the frame's script ran (`runtime-boot`); frameJsKb, what it
// downloaded first. framePane: the frame's own loader. viewerBlank: the
// viewer drawn with no slide yet. wasm*: the viewer's engine. painted: the
// first slide on its canvas. ready: the app's `ready` mark.
import { readFileSync } from 'node:fs';
const med = (xs) => { const s = xs.filter((x) => x != null && !Number.isNaN(x)).sort((a, b) => a - b); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const first = (vis, re) => vis.find(([, s]) => re.test(s))?.[0] ?? null;
const lastWith = (vis, re) => { let end = null; for (let i = 0; i < vis.length; i++) if (re.test(vis[i][1]) && vis[i + 1] && !re.test(vis[i + 1][1])) end = vis[i + 1][0]; return end; };
const mark = (marks, n) => marks?.find(([k]) => k === n)?.[1] ?? null;
for (const f of process.argv.slice(2)) {
  const d = JSON.parse(readFileSync(f, 'utf8'));
  const rows = d.runs.map((r) => {
    const av = r.app.vis, fv = r.frame?.vis ?? [], fm = r.frame?.marks ?? [], am = r.app.marks;
    const res = r.frame?.resources ?? [];
    const wasm = res.filter((x) => /\.wasm$/.test(x.url));
    const fontRes = res.filter((x) => /\.(ttf|woff2?)$/.test(x.url));
    const js = res.filter((x) => /\.js$/.test(x.url));
    return {
      bootGone: lastWith(av, /boot-loader/),
      viewOpen: mark(am, 'open'),
      fileLoading: first(av, /pane-loading:Loading preview/),
      frameMade: first(av, /iframe/),
      skeletonOn: first(av, /stage-skeleton/),
      base: mark(am, 'base'),
      frameBoot: mark(fm, 'runtime-boot'),
      frameJsKb: Math.round(js.filter((x) => x.start <= mark(fm, 'runtime-boot')).reduce((s, x) => s + x.transfer, 0) / 1024),
      loadReceived: mark(fm, 'load-received'),
      framePane: first(fv, /pane-loading/),
      chunkEnd: mark(fm, 'chunk:pptx-view:end'),
      viewerBlank: first(fv, /viewer/),
      wasmStart: wasm[0]?.start ?? null, wasmEnd: mark(fm, 'wasm:pptx-view:end'), wasmKb: Math.round(wasm.reduce((s, x) => s + x.transfer, 0) / 1024), wasmRawKb: Math.round(wasm.reduce((s, x) => s + x.dec, 0) / 1024),
      fontsKb: Math.round(fontRes.reduce((s, x) => s + x.transfer, 0) / 1024),
      painted: first(fv, /canvas-painted/),
      ready: mark(am, 'ready'),
      skeletonOff: lastWith(av, /stage-skeleton/),
    };
  });
  console.log(`\n## ${d.mode} ${d.name} (${rows.length} runs)`);
  for (const k of Object.keys(rows[0])) console.log(`  ${k.padEnd(13)} ${String(med(rows.map((r) => r[k]))).padStart(6)}   runs ${rows.map((r) => r[k]).join(' | ')}`);
}
