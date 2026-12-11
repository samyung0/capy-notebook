// Timelines for the bursts the mock cannot show, built from the code's
// intervals and the per-action counts measured under MSW, scored with the
// gateway's GCRA (burst = limit, starting full).
import { peak, refused } from './core.mjs';

const LIMITS = [60, 120, 180, 300];
const PER_ITEM = Number(process.env.PER_ITEM ?? 2); // bulk: requests per item
const out = [];
function score(name, times, note) {
  const p = peak(times);
  out.push({ name, note, peak: p.count, refusals: LIMITS.map((l) => refused(times, l)), total: times.length });
}
const range = (n, from, step) => Array.from({ length: n }, (_, i) => from + i * step);
// Deterministic spread in [0, 1).
const frac = (i) => (i * 0.6180339887) % 1;

// A workspace page's load (16 requests, measured) before each burst.
const load = range(16, 0, 60);

// 1. Uploading N files into the open workspace: a ticket and the multipart
// upload per file, about 4 uploading at once at 1.5 s each; then each file
// polls the file list every 5 s until it is ready (ingest end spread over
// `ingest` seconds), and the transfer panel polls every 4 s while any is.
function upload(n, ingest) {
  const times = [...load];
  const ups = [];
  for (let i = 0; i < n; i++) {
    const start = 5000 + Math.floor(i / 4) * 1500;
    times.push(start, start + 200);
    ups.push(start + 1500);
  }
  const lastEnd = Math.max(...ups.map((u, i) => u + 20_000 + frac(i) * ingest * 1000));
  ups.forEach((u, i) => {
    const end = u + 20_000 + frac(i) * ingest * 1000;
    for (let t = u + 5000; t < end; t += 5000) times.push(t);
  });
  for (let t = ups[0] + 4000; t < lastEnd; t += 4000) times.push(t);
  return times;
}
score('upload 10 files, ingest 3 min', upload(10, 180), '');
score('upload 20 files, ingest 3 min', upload(20, 180), '');
score('upload 20 files, ingest 8 min', upload(20, 480), '');

// 2. Opening a note with N images: one resolve per image node at mount.
for (const n of [30, 80, 150])
  score(`note with ${n} images`, [...load, ...range(n, 1500, 10)], '');

// 3. Select all and act on N items, one request after another at `ms` each
// (the next starts when one answers), with the measured requests per item:
// Trash's Restore 2.8 (99 items, 3 pages loaded), Files' Delete 4.4 (243
// items, 7 pages loaded); the extra are the lists' refetches each success
// starts.
for (const [label, per, n, ms] of [
  ['Trash restore', 2.8, 30, 150], ['Trash restore', 2.8, 100, 150],
  ['Files delete', 4.4, 30, 150], ['Files delete', 4.4, 60, 150], ['Files delete', 4.4, 120, 150], ['Files delete', 4.4, 240, 150],
  ['Files delete', 4.4, 120, 400],
]) {
  const times = [...load];
  let owed = 0;
  for (let i = 0; i < n; i++) {
    owed += per;
    let k = 0;
    while (owed >= 1) { times.push(5000 + i * ms + k * 20); owed -= 1; k++; }
  }
  score(`${label}, ${n} items at ${ms} ms each`, times, '');
}

// 4. AI marking running for 5 min: the report and an open attempt both poll
// every 3 s, while staff browse (20 a minute).
{
  const times = [...load];
  for (let t = 3000; t < 300_000; t += 3000) times.push(t, t + 700);
  for (let t = 1000; t < 300_000; t += 3000) times.push(t);
  score('AI marking 5 min, report + attempt polls, browsing 20/min', times, '');
}

// 5. Staff grading by hand: each saved mark is its POST and 9 refetches
// (measured: the attempt twice, the report twice, the assignment, its
// members, materials, To do), one answer every `gap` seconds for 3 minutes.
for (const gap of [10, 5, 3]) {
  const times = [...load];
  for (let t = 5000; t < 185_000; t += gap * 1000) for (let k = 0; k < 10; k++) times.push(t + k * 30);
  score(`grading by hand, a mark every ${gap} s for 3 min`, times, '');
}

function table(title, rows) {
  console.log(`\n${title}\n`);
  console.log('| Burst | Peak / 60 s | Total | ' + LIMITS.map((l) => `${l}/min refuses`).join(' | ') + ' |');
  console.log('| --- | --- | --- | ' + LIMITS.map(() => '---').join(' | ') + ' |');
  for (const o of rows) console.log(`| ${o.name} | ${o.peak} | ${o.total} | ${o.refusals.join(' | ')} |`);
}
table('Before (origin/main 698c9e99d)', out.splice(0));

// After the fan-out fixes (2026-12-01). Each burst as above, with the code's
// new costs.

// 1. Uploads: the tickets and uploads as before; then one request every 10 s
// for every file still ingesting (ingestPoll.ts), and a read of the file list
// when a file ends (the stream's per-file end event at worst; the poll reads
// once per tick).
function uploadAfter(n, ingest) {
  const times = [...load];
  const ups = [];
  for (let i = 0; i < n; i++) {
    const start = 5000 + Math.floor(i / 4) * 1500;
    times.push(start, start + 200);
    ups.push(start + 1500);
  }
  const ends = ups.map((u, i) => u + 20_000 + frac(i) * ingest * 1000);
  for (const end of ends) times.push(end + 300);
  const lastEnd = Math.max(...ends);
  for (let t = ups[0] + 10_000; t < lastEnd; t += 10_000) times.push(t);
  return times;
}
score('upload 10 files, ingest 3 min', uploadAfter(10, 180), '');
score('upload 20 files, ingest 3 min', uploadAfter(20, 180), '');
score('upload 20 files, ingest 8 min', uploadAfter(20, 480), '');

// 2. A note with N images: the images near the screen resolve at open
// (OPEN_IMAGES, measured on the 150-image note), the rest as the reader
// scrolls through the note in `scroll` seconds.
const OPEN_IMAGES = Number(process.env.OPEN_IMAGES ?? 4);
for (const [n, scroll] of [[30, 30], [80, 30], [150, 30], [150, 10]]) {
  const times = [...load, ...range(Math.min(n, OPEN_IMAGES), 1500, 10)];
  const rest = n - Math.min(n, OPEN_IMAGES);
  for (let i = 0; i < rest; i++) times.push(3000 + Math.floor((i / rest) * scroll * 1000));
  score(`note with ${n} images, scrolled to the end in ${scroll} s`, times, '');
}

// 3. Select all, then act on N items: one request per item, the shown list
// read once at the end (its loaded pages, PAGES).
const PAGES = 7;
for (const [label, n, ms] of [
  ['Trash restore', 100, 150], ['Files delete', 120, 150], ['Files delete', 240, 150],
  ['Files delete', 120, 400], ['Files delete', 240, 400],
]) {
  const times = [...load];
  for (let i = 0; i < n; i++) times.push(5000 + i * ms);
  for (let k = 0; k < PAGES; k++) times.push(5000 + n * ms + k * 150);
  score(`${label}, ${n} items at ${ms} ms each`, times, '');
}

// 4. Unchanged: AI marking's polls.
{
  const times = [...load];
  for (let t = 3000; t < 300_000; t += 3000) times.push(t, t + 700);
  for (let t = 1000; t < 300_000; t += 3000) times.push(t);
  score('AI marking 5 min, report + attempt polls, browsing 20/min', times, '');
}

// 5. Grading by hand: the POST, then the report, the assignment and the
// members' progress (measured), and the stream's `todo` event's To do and
// assignment list about a second later (production only).
for (const gap of [10, 5, 3]) {
  const times = [...load];
  for (let t = 5000; t < 185_000; t += gap * 1000) {
    for (let k = 0; k < 4; k++) times.push(t + k * 30);
    times.push(t + 1200, t + 1230);
  }
  score(`grading by hand, a mark every ${gap} s for 3 min`, times, '');
}
table('After (the fan-out fixes)', out);
