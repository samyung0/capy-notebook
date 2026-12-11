# The canvas page without Slate (2026-12-07)

The rest of change 5 in [2026-12-02-cold-load.md](2026-12-02-cold-load.md):
the canvas page loaded Slate although nothing on it edits a note. Epo picked
the fix on 2026-12-07 ("Yes, move them").

## Why Slate was there

The canvas presence code (`src/features/canvas/boardPresence.ts`) took three
helpers from `src/features/notes/notePresence.ts`: the room's 4 KiB cap on an
awareness state, the base64 decoder for a Yjs position, and the send
throttle. None of them uses Slate, but the same file holds the note caret
code, which imports `@slate-yjs/core` and `platejs` at the top. A file's
imports load with it whichever of its functions a page calls, so
`BoardPresenceMarks` → `boardPresence` → `notePresence` brought Slate to the
canvas page.

The helpers now live in `src/features/collaboration/awarenessWire.ts`, which
imports only Yjs and the base64 helpers; notes and the canvas both read them
there.

## Measured

The stats build (`vite.stats.config.ts`, no environment values) of main
(`d899e3096`) and of the branch, on the ingest host, offline
(`2026-12-07-host/host-canvas.sh`); `bundle-report.mjs --route
src/routes/Canvas.tsx` (`2026-12-07-host/report-*.txt`). The entry is the same
in both (42 files, 416 KB at brotli 5).

| Canvas route past the entry | Files | Raw | Brotli 5 | Brotli 11 |
| --- | --- | --- | --- | --- |
| Main | 98 | 1111 KB | 377 KB | 348 KB |
| Branch | 95 | 880 KB | 314 KB | 292 KB |

Gone from the page (estimated minified KB): `slate` 115.3, `lodash` 39.9,
`@platejs/slate` 33, `slate-dom` 27.7, `@slate-yjs/core` 23.3, `is-hotkey`
2.5, `compute-scroll-into-view` 2.9. A static import walk from
`src/routes/Canvas.tsx` and `src/routes/WorkspaceCanvas.tsx` reaches no
Slate package; Slate still comes with what the canvas loads on demand (a
quiz card's text editor, the deleted-edits file, a late merge).

## Still on the canvas page

The largest pieces left are zod (114.7 KB), `src/features/questions`
(93.9 KB), yaml (56.8 KB) and react-hook-form (32 KB). The import walk's
shortest paths: zod and react-hook-form come with the canvas picker's rename
dialog (`useCanvasPicker` → `NameFormDialog`), yaml with the plane editor
(`PlaneEditorHost` → `GraphEditor` → `materials/staticViews` →
`materials/document` → `materials/blocks`). Not changed here.

## On UAT (`9d78d0630`)

The probe on the deploy that carried it (`2026-12-07-uat/uat-9d78.json`,
six runs, against `uat-1207.json` on `b4afe6482`): the canvas page's files
past the entry went from 251 to 245 and 1421 to 1350 KB on the wire; the
difference is Slate's chunks (four `index` chunks and `index.es`, −68 KB)
and `notePresence` for the smaller `awarenessWire`, −225 KB raw against the
build's −231 KB. The usable time (median 6111 → 6764 ms) moved with the
link, whose single runs spread 5.1 to 10.0 s.
