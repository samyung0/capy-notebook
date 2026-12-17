// Run from the repository root with the release binary and pnpm fonts:picture.
// One cold drawing child per sample, as on the MCP path. No gateway cache hits.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as Y from 'yjs';

const binary =
  process.argv[2] ?? 'collaboration-rs/target/release/capy-collaboration';
const first = readFileSync(
  'collaboration-rs/crates/server/fixtures/board-first-state.bin'
);
const fixtures = 'collaboration-rs/crates/picture/fixtures';
function fill(map, obj) {
  for (const [key, value] of Object.entries(obj)) {
    if (value?.$map) {
      const nested = new Y.Map();
      map.set(key, nested);
      fill(nested, value.$map);
    } else if (value?.$text !== undefined) {
      if (typeof value.$text !== 'string') throw Error('rich text fixture');
      map.set(key, new Y.Text(value.$text));
    } else map.set(key, value);
  }
}
function request(name) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, first);
  const surface = [...doc.getMap('blocks').values()].find(
    (b) => b.get('sys:flavour') === 'affine:surface'
  );
  const elements = surface.get('prop:elements').get('value');
  const fixture = JSON.parse(
    readFileSync(fixtures + '/' + name + '.json', 'utf8')
  );
  for (const el of fixture.elements) {
    const map = new Y.Map();
    elements.set(el.id, map);
    fill(map, el);
  }
  const bytes = Y.encodeStateAsUpdate(doc);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(bytes.length);
  return Buffer.concat([head, bytes, Buffer.alloc(4)]);
}
// A fresh parent reports the child's CPU and high-water RSS independently.
// /usr/bin/time rounds CPU to 10 ms, too coarse for these drawings.
const measure = `
import resource, subprocess, sys, time
data = sys.stdin.buffer.read()
start = time.perf_counter()
r = subprocess.run([sys.argv[1],"picture"],input=data,capture_output=True,timeout=20)
elapsed = time.perf_counter()-start
if r.returncode or r.stdout[:1]!=b'P':
    sys.exit(str(r.stderr[:300]+r.stdout[:120]))
width,height = (int.from_bytes(r.stdout[i:i+4],"little") for i in (1,5))
assert (width,height)==((784,490) if sys.argv[2]=="1" else (1568,980))
u=resource.getrusage(resource.RUSAGE_CHILDREN)
rss=u.ru_maxrss/(1048576 if sys.platform=="darwin" else 1024)
print(f"{width},{1000*(u.ru_utime+u.ru_stime):.2f},{1000*elapsed:.2f},{rss:.2f},{len(r.stdout)-9}")
`;
function draw(input, small) {
  const mode = small ? '1' : '0';
  const result = spawnSync('python3', ['-I', '-c', measure, binary, mode], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      CAPY_PICTURE_FONTS: 'collaboration-rs/crates/picture/fonts/server',
      CAPY_PICTURE_MEMORY_LIMIT: String(100 << 20),
      CAPY_PICTURE_SMALL: mode,
    },
  });
  if (result.status !== 0) throw Error(result.stderr || String(result.error));
  return result.stdout.trim();
}
console.log('fixture,round,width,cpu_ms,wall_ms,peak_mib,webp_bytes');
for (const name of [
  'exam',
  'exam-angles',
  'exam-constructions',
  'solids',
  'statistics',
  'frequencies',
]) {
  const input = request(name);
  for (let round = 0; round < 6; round++) {
    for (const small of round % 2 ? [true, false] : [false, true]) {
      const result = draw(input, small);
      if (round) console.log([name, round, result].join(','));
    }
  }
}
