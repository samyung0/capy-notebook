# The canvas pages without the plane editor (2026-12-08)

After Slate left the canvas page
([2026-12-07-canvas-slate.md](2026-12-07-canvas-slate.md)), its largest
pieces were zod, the question code, yaml and react-hook-form. Epo picked one
of them on 2026-12-08: "the question files are a lot, that one should be
separated, react hook forms/zod are used quite often anyway its fine to load
these".

## Why the question code was there

Both canvas pages (`src/routes/Canvas.tsx`, `src/routes/WorkspaceCanvas.tsx`)
call `usePlaneEditor` (`src/features/questions/PlaneEditorHost.tsx`), and that
file imported `GraphEditor` at the top. The editor only shows when a plane
card is opened, but its imports came with every canvas open:

- the graph editor itself and the question code it uses;
- `materials/staticViews` (its figure previews) → `materials/document` →
  `materials/blocks`, which reads embedded blocks with yaml;
- the charts and Radix's select.

zod and react-hook-form come with the canvas picker's Rename dialog
(`useCanvasPicker` → `NameFormDialog`), and the board needs zod anyway
(`boardRules` → `questions/validation`). They stay.

## The change

`GraphEditor` loads as its own chunk through the block code loader
(`graphEditorCode` in `src/features/materials/blockCode.ts`):

- `usePlaneEditor` preloads it once the page is idle (`preloadWhenIdle`), so
  a plane card opens at once;
- a plane opened before it arrives shows the pane loader (`PaneLoading`) over
  the board;
- a load that failed shows "This block cannot be shown" with the Reload
  toast, as any block's code does (error-handling "A note's Preview loads the
  code its blocks need").

## Measured

The stats build (`vite.stats.config.ts`) of main (`d518b2851`) and of the
change, on the Mac. The Mac has no compiled BetterOffice engines, which the
config builds as empty modules, and this worktree had no built BetterOffice
packages, so both builds took the main checkout's built `dist/` folders
(another BetterOffice commit; no Office code is on these pages).
`bundle-report.mjs --route` (`2026-12-08-mac/report-*.txt`).

| Past the entry | Files | Raw | Brotli 5 | Brotli 11 |
| --- | --- | --- | --- | --- |
| Account Canvas page, main | 95 | 928 KB | 330 KB | 306 KB |
| Account Canvas page, change | 76 | 569 KB | 202 KB | 188 KB |
| Workspace canvas view, main | 97 | 924 KB | 329 KB | 305 KB |
| Workspace canvas view, change | 78 | 564 KB | 200 KB | 186 KB |

Gone from the account page (estimated minified KB):

- the question code: 106.3 → 16.2;
- `src/features/graph`: 57 → 0;
- yaml: 56.8 → 0;
- messages: 91.1 → 51.5;
- `src/features/materials`: 46.4 → 24.4;
- Radix's select: 19.7 → 0;
- the charts: 11.3 → 0.

The idle canvas prefetch (`#canvas-files`) shrinks the same way: the pages'
own files 77 → 62, 197 → 136 KB at brotli 5.

**The entry grew by 8 KB raw, 2 KB at brotli 5** (43 → 44 files), from
Rollup's small-chunk merge, not from this change's code.
`experimentalMinChunkSize: 1000` (`vite.config.ts`) moved three tiny modules
the entry needs into chunks that also hold BetterOffice's font coverage code:
`useLoadedChunk`, a react-dom shim and `materialIconMappings`, under 1 KB
together. The coverage code is `fonts-intl/src/index.ts` and `cmapCoverage.ts`,
8.7 KB. Before, those modules had merged elsewhere. The entry's modules
changed by +18 and −16 KB, mostly messages.

## On UAT (2026-12-09)

Merged as `16c515959`, live on UAT at `5ae020ed3`. `probe.cjs --runs 5
--pages canvas,todo` (`2026-12-09-uat/canvas-after-split.json`), compared
with the last canvas run before it, `2026-12-06-mac/uat-1206.json` (six
runs). Seven deploys sit between the two, and today's link was faster
(DOMContentLoaded p50 2051 → 1197 ms, first byte 550 → 410 ms), so the times
below don't say what the split saved. The files say where the code went.

| Canvas page, cold, p50 | 2026-12-06 | 2026-12-09 |
| --- | --- | --- |
| Script before first paint | 199 files, 2782 KB | 193 files, 2670 KB |
| Script from first paint to usable | 78 files, 324 KB | 84 files, 343 KB |
| `GraphEditor` file starts | 0.7–4.0 s before first paint | 1–2 ms after first paint |
| First paint | 2975 ms | 2522 ms |
| Usable | 5902 ms | 4693 ms |

(KB here is what crossed the wire, brotli as served.)

**The editor left the code before first paint, about 112 KB.** The bundle
report's estimate was 128 KB at brotli 5. Other code landed in between.

**The idle preload fires at first paint, not once the board is in.**
`requestIdleCallback` finds the main thread idle as soon as the page paints,
while the board's last files are still coming. So in every run the editor's
16 files, 95 KB (`GraphEditor`, `QuestionView`, yaml's `document`, `Select`,
`PlotChart`, `Mermaid` and smaller ones), start 1–2 ms after first paint. They
share the connection with the 67 files, 201 KB, the page still fetches before
it is usable. Sentry's replay (46 KB) starts in the same moment, from its own
idle load. The script fetched before usable is about the same either way:
1964 → 1982 KB. The files are cached for a year (immutable), so this happens
on the first canvas open after each deploy, per device.

Epo kept the preload where it is (2026-12-09): the first plane card opens at
once, and the overlap costs only the first canvas open after a deploy.
