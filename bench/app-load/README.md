# App load

The signed-in app's own page load: what a cold first load (empty HTTP cache)
and a warm reload of a page download, in what order, and what each stage
waits on. Measured on the deployed UAT site, or on a local production build
served under the app's address for before/after comparisons. Manual; not in
CI.

## Scripts

| Script | Does |
| ------ | ---- |
| `scripts/probe.cjs` | Signs in once with a Clerk sign-in token, then loads each page in a fresh browser context: request timings, the first page's paint, when the page is usable, long tasks; `--warm` reloads it cached, `--trace` adds a Chrome trace (script compile and run per file). The canvas page creates an empty canvas per run and trashes it, and first trashes any probe canvas a killed run left. |
| `scripts/summarize.mjs` | Medians of each stage (HTML, entry files, Clerk's script and API, the page's chunks, `/api/me`, the page's own reads, first paint, usable) from one or more probe results. |
| `scripts/compare.mjs` | Probe results side by side, one row per configuration and page: medians of Clerk loaded, `/api/me` answered, first page drawn and usable; `--max-dcl` leaves out runs whose entry downloaded in a bad minute of the link. |
| `scripts/vite.stats.config.ts` | The app's production build (the editor benches' build, with any uncompiled BetterOffice engine as an empty module) plus a record of every chunk's modules and importers. |
| `scripts/bundle-report.mjs` | From that record: the entry's files, sizes (raw, brotli 5 and 11) and contents by package, and what a lazy route adds past the entry. |
| `scripts/serve-local.mjs` | Serves a local build on HTTPS/HTTP/2 with brotli and the app's cache headers, forwarding `/api/*` to UAT, for `probe.cjs --resolve`. |

## Running

```bash
# The clock offset: sntp prints how far the machine is off; pass its negative in ms.
sntp time.apple.com
node bench/app-load/scripts/probe.cjs --offset=-82500 --runs 3 --pages canvas,todo --warm --out result.json
node bench/app-load/scripts/summarize.mjs result.json
```

A build's contents (never `pnpm run` in a worktree; give the build its own
output directory):

```bash
CAPY_ENV_DIR=<dir with the build's VITE_* and B2_* values> STATS_OUT=stats.json \
  node --max-old-space-size=6144 node_modules/vite/bin/vite.js build \
  --config bench/app-load/scripts/vite.stats.config.ts --outDir <dist> --emptyOutDir
node bench/app-load/scripts/bundle-report.mjs stats.json <dist> --route src/routes/Canvas.tsx --route src/routes/Todo.tsx
```

A local build compared on the same machine:

```bash
node bench/app-load/scripts/serve-local.mjs <dist> --port 8443
node bench/app-load/scripts/probe.cjs --offset=-82500 --resolve 127.0.0.1:8443 --throttle 150,8000 --out local.json
```

The probe reads `CLERK_SECRET_KEY` and `UAT_OWNER_EMAIL` from the main
checkout's `deploy/.env.uat` and prints neither. Never route requests through
Playwright (`context.route`): it turns the HTTP cache off and changes timing.

## Reports

`reports/YYYY-MM-DD-<topic>.md`, with raw probe results beside them in
`reports/YYYY-MM-DD-<machine>/`.
