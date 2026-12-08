// Clerk's /v1/environment per page in probe.cjs results: how many runs opened
// a new connection for it (connection setup recorded) rather than reusing
// clerk-js's, the setup's median, and the call's median start to end.
//   node clerk-conn.mjs result.json [more.json …]
import { readFileSync } from 'node:fs';

const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  if (!s.length) return null;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const byPage = new Map();
for (const file of process.argv.slice(2))
  for (const run of JSON.parse(readFileSync(file, 'utf8')).runs) {
    const env = run.foreign.find((r) => /\/v1\/environment$/.test(r.url));
    if (!byPage.has(run.page)) byPage.set(run.page, []);
    byPage.get(run.page).push(env);
  }
for (const [page, envs] of byPage) {
  const setups = envs.filter((e) => e.connectStart != null).map((e) => e.connectEnd - e.connectStart);
  console.log(
    `${page}: new connection in ${setups.length} of ${envs.length} runs, setup ${median(setups) ?? '-'} ms, call ${median(envs.map((e) => e.end - e.start))} ms`
  );
}
