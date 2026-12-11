// What reading memory back from swap costs on the host (2026-12-11 run):
// fills `MiB` of buffers in a container whose memory limit holds a fraction
// of them, so the rest goes to swap, then times touching pages back in at
// random (a room's scattered structs) and in order (a whole-document walk).
//
//   docker run --rm -m 256m --memory-swap 3g -v <dir>:/s:ro node:22-alpine \
//     node /s/swap.mjs 1024
const MiB = Number(process.argv[2] ?? 1024);
const PAGE = 4096;
const CHUNK = 64 << 20;
const now = () => Number(process.hrtime.bigint()) / 1e6;

const chunks = [];
let started = now();
for (let made = 0; made < MiB << 20; made += CHUNK) {
  const chunk = Buffer.allocUnsafeSlow(CHUNK);
  for (let at = 0; at < CHUNK; at += PAGE) chunk[at] = (at >> 12) & 0xff;
  chunks.push(chunk);
}
const fillMs = now() - started;
const pages = (MiB << 20) / PAGE;
const perChunk = CHUNK / PAGE;

// Random single-page reads, each most likely a fault from swap.
const samples = [];
let sum = 0;
for (let i = 0; i < 4000; i += 1) {
  const page = Math.floor(Math.random() * pages);
  const t = now();
  sum += chunks[Math.floor(page / perChunk)][(page % perChunk) * PAGE];
  samples.push(now() - t);
}
samples.sort((a, b) => a - b);
const at = (q) => samples[Math.min(samples.length - 1, Math.floor(q * samples.length))];

// Every page in order.
started = now();
for (const chunk of chunks) for (let a = 0; a < CHUNK; a += PAGE) sum += chunk[a];
const seqMs = now() - started;

console.log(JSON.stringify({
  MiB, fillMs: Math.round(fillMs), fillMiBs: Math.round(MiB / (fillMs / 1000)),
  randomPageMs: { p50: at(0.5), p90: at(0.9), p99: at(0.99), mean: samples.reduce((a, b) => a + b, 0) / samples.length },
  sequentialMs: Math.round(seqMs), sequentialMiBs: Math.round(MiB / (seqMs / 1000)), sum,
}));
