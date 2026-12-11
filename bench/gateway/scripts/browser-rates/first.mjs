// Items done before a bulk run's first 429 (the run stops there).
function firstRefusal(times, limit) {
  const interval = Math.floor(60000 / limit), tol = interval * limit;
  let tat = 0;
  for (let i = 0; i < times.length; i++) {
    const now = times[i]; const base = tat < now ? now : tat; const next = base + interval;
    if (now < next - tol) return i; tat = next;
  }
  return -1;
}
const load = Array.from({ length: 16 }, (_, i) => i * 60);
// PER=1: after the fix, one request per item (the list is read at the end).
const per1 = process.env.PER === '1';
for (const [label, per, ms] of per1
  ? [['Select all, one request per item', 1, 150], ['Select all, one request per item', 1, 400]]
  : [['Trash restore', 2.8, 150], ['Files delete', 4.4, 150], ['Files delete', 4.4, 400]]) {
  const times = [...load]; const item = [...load.map(() => -1)];
  let owed = 0;
  for (let i = 0; i < 2000; i++) { owed += per; let k = 0; while (owed >= 1) { times.push(5000 + i * ms + k * 20); item.push(i); owed -= 1; k++; } }
  console.log(label, ms, [60, 120, 180, 300].map((l) => { const f = firstRefusal(times, l); return `${l}: ${f < 0 ? 'none' : item[f]}`; }).join(', '));
}
