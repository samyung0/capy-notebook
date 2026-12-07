# Cold-load changes 1–4, built and measured (2026-12-06)

Epo picked changes 1–4 of [2026-12-02-cold-load.md](2026-12-02-cold-load.md)
on 2026-12-06 ("Yes, build 1–4") and dropped change 3, brotli 11, once it was
built ("Drop brotli 11", 2026-12-07). This report says what changed on main
since that report, what this branch changes, and the before/after numbers.
UAT ran `4741fcbeb`; "before" is that commit, "after" is it plus this
branch's changes.

## What main changed since 2026-12-02

Main (`2a53b43ba` and its follow-ups, on UAT since 2026-12-04) already did
part of the earlier list:

- **Clerk's script starts with the page**, at its exact version (6.49.0, no
  `@6` redirect), for a visitor whose `__client_uat` cookie shows a session.
  The tag is anonymous (`crossOrigin = 'anonymous'`), so change 1's
  connection half was still open.
- **The page's code loads at boot** (`router.loadRouteChunk` in
  `src/main.tsx`, signed-in visitors only): the earlier change 2.
- **Pages draw from the stored query cache** before Clerk answers, which
  covers "the shell before Clerk".
- **/todo no longer pulls zod and yaml**: the `QuestionView` chain went with
  `ChoiceMarker`'s split. Its code past the entry is 35 files, 107 KB raw on
  UAT (was 47 files).
- **HTTP/3 is on** for the zone: the HTTPS DNS record offers `h3,h2` and
  responses carry `alt-svc: h3`. The earlier change 7 is done.
- **Cloudflare now answers Chrome with zstd.** For UAT's 37 entry files:
  zstd 563 KB (what Chrome gets), brotli 549 KB, brotli 11 465 KB.

Still open from the earlier list: change 5's canvas half (Slate still
reaches the canvas page through `boardPresence.ts` →
`notes/notePresence`), and the "not proposed" items.

## UAT as deployed today

`probe.cjs --runs 6` on `4741fcbeb` (`2026-12-06-mac/uat-1206.json`), the
same link as before (VPN to Osaka), medians in ms:

| Stage | Canvas deep link | /todo |
| --- | --- | --- |
| HTML, last byte | 655 | 511 |
| Entry: 37 files, 560 KB on the wire | 656 → 1974 | 511 → 1405 |
| DOMContentLoaded | 2051 | 1475 |
| Clerk's script (exact version, from the page's tag) | 648 → 1783 | 522 → 2164 |
| Clerk's `/v1/environment` and `/v1/client` | 2169 → 2892 | 2186 → 2810 |
| `/api/me` | 2916 → 3852 | 2826 → 3450 |
| First page drawn | 2975 | 2864 |
| Usable | **5902** | **3443** |

2026-12-02 measured 8284 and 5675 for the same pages on a slower day of
this link; the stages now overlap as main's changes intended (Clerk's script
beside the entry, the page's code at boot).

In all 12 runs Clerk's `/v1/environment` opened a new connection (setup 171
to 323 ms, median ~255 ms) while the script's connection sat idle: change 1
below.

## The changes

### 1. Clerk's early tag is a classic script

`vite-clerk-script.ts` no longer sets `crossOrigin`. Chrome then fetches
clerk-js with credentials, and Clerk's API calls (also credentialed) reuse
its connection (checked with CDP connection ids on 2026-12-02,
`2026-12-02-mac/conn-exp6.cjs`). Saves one connection setup per cold load,
~0.25 s today and ~0.57 s on 2026-12-02. Errors thrown inside clerk-js now
reach Sentry's global handler as "Script error." without a stack.

### 2. Chunks keep their names when only the release changes

A deploy renamed nearly every file, whether its code changed or not. Three
things wrote the release into the code:

- Sentry's Vite plugin injected `SENTRY_RELEASE={id:"<sha>"}` into every
  chunk (33 of UAT's 37 entry files carry it). My 2026-12-02 local build
  missed this: the plugin runs only with an upload token.
- `import.meta.env.VITE_RELEASE_SHA` was compiled into `appRelease`,
  `observability`, `queryPersistence` and `keptPages`.
- Any chunk that reads `import.meta.env` as a whole object gets every
  `VITE_` value written in, the release included: `src/lib/features.ts` (in
  the entry's `main` chunk) and zustand's devtools middleware (a shared
  chunk and two worker bundles).

A renamed chunk renames every chunk that imports it, so these reached
almost everything.

The fix: the app reads its release from the page's `capy-release` meta
(`src/lib/release.ts`); the build takes it as `RELEASE_SHA`, which is not a
`VITE_` variable, so it never enters `import.meta.env`; a small plugin fills
the meta (`vite.config.ts`); and Sentry's plugin injects nothing
(`release.inject: false`, `Sentry.init` names the release).

Measured by building each tree twice, offline, with two different releases
and nothing else changed (ingest host, `node:22`, `--network none`):

| | Scripts renamed | Entry renamed (brotli 5) | Canvas page renamed |
| --- | --- | --- | --- |
| Before | 456 of 716 | 35 of 39 files, 453 of 502 KB | 96 of 97 files, 391 of 393 KB |
| After | 0 of 716 | 0 | 0 |

So after a deploy, a returning visitor now downloads only the chunks whose
code changed (and those that import them), not the whole app again.

### 3. Brotli 11 for scripts and stylesheets: built, then dropped

Cloudflare's static layer picks its own compression, so serving quality 11
took the deploy as well as the app: staging stored each `.js`, `.mjs` and
`.css` only as `<name>.br` at quality 11, and `run_worker_first` sent those
requests to the assets Worker, which sent the stored bytes as they were
(`encodeBody: "manual"`); Cloudflare's edge decoded them for a client
without brotli. The built version is `facfbf6e1` on
`claude/lucid-clarke-b323d0`.

| | Cloudflare today | Brotli 11 |
| --- | --- | --- |
| Entry (UAT's files) | 563 KB zstd, 549 KB brotli | 465 KB |
| Entry (after build) | 460 KB at brotli 5 | 417 KB |
| Canvas page past the entry | 390 KB at brotli 5 | 361 KB |
| /todo past the entry | 47 KB at brotli 5 | 44 KB |

Against ~17% fewer bytes on a first load: every script and stylesheet
request would run the Worker and be billed at the Workers request rate (fonts
and images stay free static hits); staging compressed the after build's 730
files (28.1 → 7.1 MB) in 10.6 s on the Mac's 8 cores; and the review found
three deploy paths that needed guards (redeploying a commit from before the
change, the post-deploy check never reading a script, a deploy run by hand).
Epo dropped it on 2026-12-07; the branch serves scripts as main does.

### 4. Sentry Replay after the first page

`startReplay` (`src/lib/observability.ts`) adds Replay once the router has
resolved the first page and the browser is idle (`src/main.tsx`). The entry
loses 136 KB raw, 42 KB at brotli 5 (502 → 460 KB); Replay is its own
`sentryReplay` chunk (135 KB raw, 42 KB). A replay on error holds only what
happened after it loaded.

## Before and after, timed

Both builds served from the Mac under UAT's address (`serve-local.mjs`),
`/api/*` forwarded to UAT, Clerk on its real host, Chrome throttled to
150 ms and 8 Mbit/s; six rounds, before and after interleaved in each
(`ab.sh`). Rerun on 2026-12-07 once brotli 11 was dropped, both builds at
brotli 5, about Cloudflare's own level (`2026-12-06-mac/rerun-1207/`).
Medians in ms (`compare.mjs`):

| Page | Config | Clerk loaded | `/api/me` | First page | Usable |
| --- | --- | --- | --- | --- | --- |
| Canvas | before | 2207 | 2671 | 2265 | 4862 |
| Canvas | after | 1559 | 2183 | 2209 | **4522** |
| /todo | before | 2115 | 2628 | 2193 | 2679 |
| /todo | after | 1740 | 2210 | 1802 | **2216** |

Clerk's API calls opened a second connection in all 12 before runs and in
none of the 12 after runs; from Clerk's script landing to its `/v1/client`
answer took ~0.99 s (canvas) and ~0.96 s (/todo) before, ~0.52 s and
~0.49 s after. The entry was 513 KB on the wire before and 472 KB after
(Replay out), and DOMContentLoaded moved 1098 → 1020 ms (canvas) and
1074 → 974 ms (/todo); Clerk gates the page, so the connection matters more
than the bytes. Single runs spread by up to 1.5 s (canvas before: 4605 to
6146), Clerk's script download alone by 0.8 to 2.5 s.

The first run, on 2026-12-06 with the after build at brotli 11
(`2026-12-06-mac/local-*.json`), measured canvas 4958 → 4721 and /todo
2637 → 2290: no faster than the brotli 5 rerun, so brotli 11's ~40 KB less
on the entry did not show through this link's noise.

A deploy that changes nothing in the code no longer makes a returning
visitor download the app again (change 2); that saving is the whole cold
cost above, once per deploy, and is not in this table.

## On UAT (2026-12-07, `b4afe6482`)

Main landed changes 1, 2 and 4 as `b4afe6482`; UAT's page carries
`<meta name="capy-release" content="b4afe6482…">`. Same link as 2026-12-06
(`colo=KIX` over the VPN). Raw results in `2026-12-07-uat/`.

`probe.cjs --runs 6` against 2026-12-06's run on `4741fcbeb`, medians in ms:

| Page | Deploy | Clerk loaded | `/api/me` | First page | Usable |
| --- | --- | --- | --- | --- | --- |
| Canvas | 2026-12-06 | 2892 | 3852 | 2975 | 5902 |
| Canvas | `b4afe6482` | 3426 | 4413 | 3497 | 6111 |
| /todo | 2026-12-06 | 2810 | 3450 | 2864 | 3443 |
| /todo | `b4afe6482` | 3440 | 4264 | 3517 | 4298 |

Slower, but so was the link: the HTML's last byte came at 769 and 900 ms
(655 and 511 on 2026-12-06), and Clerk's script, the same 85 KB, took a
median ~2.0 s to download on both pages (~1.1 and ~1.6 s). Two days apart,
this link's spread hides the change.

So the change was measured on the one deploy instead: `--simulate anonymous`
(new in `probe.cjs`) puts `crossorigin` back on the page's Clerk tag, as UAT
served it before; six rounds, interleaved (`2026-12-07-uat/uat-ab.sh`):

| Page | Clerk tag | Clerk loaded | `/api/me` | First page | Usable |
| --- | --- | --- | --- | --- | --- |
| Canvas | anonymous (before) | 4153 | 5198 | 4215 | 7311 |
| Canvas | classic (deployed) | 3374 | 4677 | 3647 | **6729** |
| /todo | anonymous (before) | 5093 | 5984 | 5149 | 6070 |
| /todo | classic (deployed) | 3988 | 4672 | 4050 | **4683** |

Clerk's `/v1/environment` (`2026-12-07-uat/clerk-conn.mjs`):

| Runs | New connection | Setup | The call |
| --- | --- | --- | --- |
| 2026-12-06, 12 runs | 12 of 12 | ~260 ms | ~460 ms |
| `b4afe6482`, 12 runs | 0 of 12 | - | ~290 ms |
| Interleaved, anonymous | 12 of 12 | ~450 ms | ~750 ms |
| Interleaved, classic | 0 of 12 | - | ~230–380 ms |

The shared connection holds on UAT in every run and saves its whole setup,
~0.45 s on today's link. The usable gap (0.6 s canvas, 1.4 s /todo) carries
the link's noise too: single runs spread from 3.5 to 8.9 s (/todo,
classic) and 6.1 to 12.6 s (canvas, anonymous).

Changes 2 and 4 on UAT: the entry is 37 files, 514 KB on the wire (560 on
2026-12-06), and Replay's chunk (46 KB) starts 0–6 ms after the first page draws
in all 36 runs.

## The next deploy (`9d78d0630`, 2026-12-07)

Five branches landed on `b4afe6482` (audio captions, the empty-note check,
the rate-limit copy, card editing on its own page, the canvas without Slate),
changing 27 source files and two messages. The same probe after it
(`2026-12-07-uat/uat-9d78.json`) against the names `b4afe6482` served
(`renames.mjs`):

| Files the page loads | Kept their name | Bytes kept |
| --- | --- | --- |
| Entry | 9 of 37 | 12 of 514 KB |
| Canvas page past the entry | 50 of 125 | 188 of 1351 KB |
| /todo past the entry | 40 of 87 | 125 of 1182 KB |

Better than before change 2 (35 of 37 entry files renamed on every deploy),
but a returning visitor still downloaded almost the whole entry again. The
release is out of every file; the renames cascade from changed code instead.
A file names the files it imports (and its preload lists the stylesheets),
so a changed file renames every file that names it, and theirs. Of the 118
renamed files, nine name no other renamed file, so their own content changed
(`roots.mjs`); the two that reach most are shared by nearly everything:

- `feedback` (369 KB raw), a shared chunk that also holds the messages,
  which this deploy added to: 106 renamed files reach it.
- The one stylesheet (297 KB raw), which changes with any new utility class:
  every chunk whose preload list names it (38) renamed.

`yjs` (87 KB) renamed too, likely as the new `awarenessWire` module joined
that chunk. So a deploy that adds a message or a class renames most of the
app. Stopping the cascade takes an import map (files import stable names;
`index.html` maps them to hashed files), not chunk grouping. Not proposed
here.

## What is not measured yet

- Real error replays after the change.
