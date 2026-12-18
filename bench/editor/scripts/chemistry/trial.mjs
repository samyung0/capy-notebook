// Run each case in a fresh Node process. The first render includes module loading.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const equations = [
  '2H2(g) + O2(g) -> 2H2O(l)',
  'Ag+(aq) + Cl-(aq) -> AgCl(s) v',
  'N2(g) + 3H2(g) <=> 2NH3(g)',
  '2H2O2(aq) ->[MnO2] 2H2O(l) + O2(g) ^',
];
const [kind, widthText] = process.argv.slice(2);
const width = Number(widthText);
const start = performance.now();
let render;
if (kind === 'equation') {
  const { mhchemParser } = require('mhchemparser');
  const katex = require('./katex.min.js');
  render = (i) => {
    const tex = mhchemParser
      .toTex(equations[i % 4], 'ce')
      .replaceAll('\\longrightleftharpoons', '\\rightleftharpoons');
    katex.renderToString(tex, {
      throwOnError: true,
      trust: false,
      maxExpand: 1000,
    });
    return tex;
  };
} else {
  const rd = await require('./RDKit_minimal.js')();
  const { Resvg } = require('@resvg/resvg-js');
  const opts = JSON.stringify({
    width: 800,
    height: 400,
    bondLineWidth: 3,
    maxFontSize: 44,
  });
  render = (i) => {
    const mol =
      kind === 'reaction'
        ? rd.get_rxn('CCO.O=O>>CC(=O)O.O', '{"useSmiles":true}')
        : rd.get_mol(
            [
              'CC(=O)Oc1ccccc1C(=O)O',
              'Cn1c(=O)c2c(ncn2C)n(C)c1=O',
              'CC[C@@H](C)O',
              'C1=CC=C(C=C1)C(O)=O',
            ][i % 4],
          );
    if (!mol) throw Error('invalid structure');
    try {
      const svg = mol.get_svg_with_highlights(opts);
      const png = new Resvg(svg, {
        background: 'white',
        fitTo: { mode: 'width', value: width },
        font: { loadSystemFonts: false },
      })
        .render()
        .asPng();
      if (png.length < 1000) throw Error('empty render');
      return png;
    } finally {
      mol.delete();
    }
  };
}
const first = render(0);
const rssFirst = process.memoryUsage.rss();
const cold = performance.now() - start;
if (width) writeFileSync(kind + width + '.png', first);
const paced = process.argv[4] === 'paced';
for (let i = 0; i < 8; i++) {
  render(i);
  if (paced) await new Promise((r) => setTimeout(r, 15));
}
const count = width ? 80 : 400;
const times = [];
const before = process.cpuUsage();
for (let i = 0; i < count; i++) {
  const t = performance.now();
  render(i);
  times.push(performance.now() - t);
  if (paced) await new Promise((r) => setTimeout(r, 15));
}
const cpu = process.cpuUsage(before);
times.sort((a, b) => a - b);
console.log(
  kind,
  paced ? 'paced' : 'batch',
  rssFirst / 1024,
  process.memoryUsage.rss() / 1024,
  width || '',
  {
    count,
    cold_ms: cold,
    median_ms: times[count / 2],
    p95_ms: times[count * 0.95 - 1],
    cpu_ms: (cpu.user + cpu.system) / 1000 / count,
    maxRSS_KiB: process.resourceUsage().maxRSS,
    firstBytes: first.length,
  },
);
