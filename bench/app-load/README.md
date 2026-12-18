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
| `scripts/pptx-open.cjs` | Cold PPTX opens in View on UAT, by a click in the Files page or a deep link: both realms' `capy:office:*` marks and requests, each change of what the loaders show, and a screencast of every painted frame (`--frames`). `--extra-fetch <url>` adds a file to the deck's prefetch, to replay an older list on the same connection. The file must be one the probe account can open. |
| `scripts/pptx-stages.mjs` | From those results: each open's stages (loaders, the frame's boot, the engine, the first slide painted) and their medians. |
| `scripts/office-open.cjs` | Measures signed-in DOCX, XLSX and PPTX opens, including file delivery and frame timing. Runs Chromium on this machine or inside a temporary container on the UAT app host. |
| `scripts/office-paths.cjs` | Runs Mac diagnostics on UAT, including signed-link timing, DOCX page reuse, a minimal viewer and startup scheduling experiments. |
| `scripts/office-gateway.py` | Matches the browser run to UAT gateway access times over SSH by truncated SHA-256 of the request ID. |

## Running

```bash
# The clock offset: sntp prints the correction (e.g. -82.5 when the clock is fast); pass it in ms, sign kept.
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

A deck's open, three cold runs of each path (`--frames` keeps the screencast):

```bash
node bench/app-load/scripts/pptx-open.cjs --offset=-82500 --ws <workspace id> --file <file id> --name lecture.pptx --mode click --runs 3 --out click.json --frames frames
node bench/app-load/scripts/pptx-stages.mjs click.json
```

The probes read `CLERK_SECRET_KEY` and `UAT_OWNER_EMAIL` from the main
checkout's `deploy/.env.uat` and prints neither. Never route requests through
Playwright (`context.route`): it turns the HTTP cache off and changes timing.

### Office open

From the main checkout with authorized UAT credentials, run one browser at a
time across all machines. The account's API rate limit is shared. On a 429
stop the batch and let the account recover before further measurements.
The script creates a private workspace, uploads the three repo fixtures with
parsing off and moves the workspace to Trash on exit. Check for the final
`workspaceTrashed` entry. The optional remote arguments are the trusted
`UAT_APP_HOST` SSH destination used by `scripts/uat/apply-ops-roles.sh` and
the name of a running, disposable `capy-office-bench-*` container there.
It needs Chromium and a matching `playwright-core` in its working directory.
The runner pipes the fixtures and a single-use 60-second ticket through SSH.
Stop the temporary container after the measurement.

```bash
node bench/app-load/scripts/office-open.cjs baseline 3 > baseline.jsonl
node bench/app-load/scripts/office-open.cjs links 1 > links.jsonl
node bench/app-load/scripts/office-open.cjs experiment 4 > early.jsonl
node bench/app-load/scripts/office-open.cjs skip-deck 4 > selective.jsonl
node bench/app-load/scripts/office-open.cjs docx-row 4 > row.jsonl
```

`baseline` measures isolated workbook delivery, the first click on each file,
repeated switches and then cold and warm deep links. `links` runs only
the cold and warm deep links. The three experiments
alternate cold control and treatment order each round. `experiment` starts
Office boot and format downloads from HTML using a known fixture type.
`skip-deck` removes the speculative PPTX list on DOCX and XLSX opens.
`docx-row` requests only the DOCX engine as the file metadata response ends.
All three changes live only in the test browser.

Each JSON line records setup, a delivery sample or an open. Open times are
milliseconds since navigation or click. Request tuples give start, end and
visible transfer bytes. Cross-origin zeroes can reflect unavailable sizes.
`first` uses the DOCX painted mark and otherwise viewer ready.
See [the Dec 17 measurements](reports/2026-12-17-office-open.md) for the
test environment and limitations.

### Office startup experiments

Use the same authorized checkout and run each batch separately. Always save
each batch to a fresh directory. The `trace` mode keeps the normal HTTP cache
and UAT document. On the Mac it measures cold versus settled link requests
and checks the Word layout record before and after reopening.

```bash
node bench/app-load/scripts/office-paths.cjs trace 3 > office-paths.jsonl
python3 bench/app-load/scripts/office-gateway.py office-paths.jsonl > gateway.jsonl
```

The optional second command needs Python 3.11+, SSH access to the UAT app
host and the run's access logs. Only matching timing records leave the host.
Use the same command with any completed `office-paths` batch.

- `entry 1` tests the viewer variants over the normal connection.
- `controlled 3` rotates the full app, delayed idle callbacks and two minimal
  read-only viewers. One has a known format hint and the other waits for
  authorized metadata. Chromium receives an 80 ms latency setting and
  12 Mbps down, 4 Mbps up. Live network variability remains.
- `focus 3` uses the same profile, delays canvas prefetch alone or sets
  high priority on the XLSX link, and checks DOCX reopens after packing.

The experiments use CDP on the top-level document response in every arm
to keep the public UAT HTML and its security headers while selectively
removing the SPA module and its preload tags in the minimal viewers.
Each cold sample uses a fresh context. Keep the desktop viewport fixed.
See [Office startup on the Mac](reports/2026-12-17-office-paths.md).

## Reports

`reports/YYYY-MM-DD-<topic>.md`, with raw probe results beside them in
`reports/YYYY-MM-DD-<machine>/`.
