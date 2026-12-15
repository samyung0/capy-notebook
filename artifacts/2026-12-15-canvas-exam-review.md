# Review of `codex/canvas-exam` · 2026-12-15

Tree reviewed: `codex/canvas-exam` at `ff831909e`, worktree `/Users/sam/.codex/worktrees/canvas-exam/capy-notebook`. Diff: `git diff f41980b6b...codex/canvas-exam` (112 files, +2,985/−386); `f41980b6b` is main. The question asked: does Codex repeat the mistakes found in [the canvas-next review](2026-12-14-canvas-next-review.md)?

Three read-only reviewers (Opus 5.5, high) split the diff: MCP and server, statistics and plane print controls, solids/angles/connectors. Reports: [canvas-exam-review/](canvas-exam-review/). Nothing was changed in the worktree.

## Repeated or not

| Earlier mistake | This branch |
| --- | --- |
| Protocol not raised for new stored fields | **Not repeated.** 56 → 57 covers every new key (plane print keys, angle `arcScale`/`labelDistance`, surface `discarded`, connector `dot`, statistics style keys); TS, Go and Rust validators accept them and refuse bad values. |
| Browser and Rust draw differently | **Not repeated.** Every new option was traced line for line in both painters. Coverage gap: several options have no picture fixture (below). |
| Wrong exam convention | **Not repeated.** Straight cumulative joins start on the axis at the lowest lower boundary; stem-and-leaf takes "Stem (tens)"; histogram and polygon fixes hold; the cutaway dots only removed original edges. One wording nit. |
| Native selects/inputs, hint text, wide-first CSS, hard-coded strings | **Not repeated.** Shared Select and checkbox rows with react-hook-form and zod, no new hints, narrow-first, paraglide in en and zh, `cn()`. |
| `human/` decisions missing or removed | **Not repeated.** The four new "Epo approved" lines trace to "sure, proceed with all…" (Codex session, 2026-12-15 08:52) after Codex's proposal listed those items. They lack the quote other entries carry. |
| Stale generated files (CI failure last landing) | **Not repeated.** MCP viewer build test passes, parity corpora current, generated catalogs match Go. |
| Limits copied by hand instead of the catalog | **Repeated.** Angle sizes `0.5, 1, 1.5, 2, 3` are written out in TS, Go, three Rust crates and the guides. |
| Docs out of sync with the code / a decision | **Repeated, minor.** `view_pages` still tells agents "60 heavy calls an hour" (`server/internal/agenttools/mcp.go:296`, `pipeline/pipeline/generated/agent_tools.json:594`), against "dont expose whats available"; only the instructions text was cleaned. |
| New behaviour without tests | **Repeated, minor.** See test gaps. |

## Defects

1. **Medium · `check_drawing` drops a whole plane with an ellipse.** `server/internal/mcpserver/canvas_checks.go:23,42`: `Center` is typed `string`; an element whose `center` is a coordinate pair fails the whole record's unmarshal and the record is skipped with no observation. Confirmed by the reviewer with hand-built records and by reading the code.
2. **Medium · a cut's dotted outline goes stale.** The discarded part is stored as fixed XYZ line pairs on the surface. A plain move or free deform keeps them (`src/features/solid/moveSurface.ts:67`, `deform.ts:166`), so moving a rim corner leaves dots pointing at the old place; Edit as text, crease, fold, raise and a second cut drop it, even when the text is saved unchanged (`SurfaceEditor.tsx:86`, `boardSolidEditor.ts:2564`). No test.
3. **Medium-low · tangency observation has no threshold.** `canvas_checks.go:105-126` reports ordinary secants ("18.4° from tangency, use a touch rule") and a radius extended outside (90°); the 1e-6 on-circle test misses real near-tangents whose points were rounded to 3–4 decimals.
4. **Low-medium · the 12-observation cap is silent.** Nothing says observations were cut; 13 cuboids' size listings pushed out a junction observation.
5. **Low · preview queue.** Two gateway slots shared by all users; a waiting call has no deadline and no per-user fairness. A cancelled call frees its slot but stays charged.
6. **Low · allowance text** in `view_pages` (above).
7. **Low · angle sizes by hand** (above); the TS check has no error message.
8. **Nit · straight cumulative graph is titled "Cumulative frequency curve"** (`messages/en.json:3530`); HKDSE calls it a cumulative frequency polygon.
9. **Nit · rough dotted connectors** draw short ticks, not round dots (both painters agree).

## Test gaps

- No picture fixture for: the dotted cutaway, plane angle `arcScale`/`labelDistance`, title at axis end, bar width, exam-bar hatching, straight cumulative joins. The `exam-print` fixture sets the plane hatch flags but its region is not hatched, so plane hatching is never compared.
- Rust tests check new fields are accepted, not how they draw; no Rust plane angle scaling test.
- e2e ticks "Dotted cutaway" but never applies the cut or checks the stored value.
- Untested: new `rules.rs` messages, Rust `solid.rs` angle-size checks, dotted style in the Rust agent writer, preflight membership/card/image refusals, the junction and overlap checks.

## What holds

- **Creation preflight:** membership and card gates run first with the write's own rules; a failure after creation still names the canvas; images wait for the canvas.
- **Preview cache:** a hit only after both access checks and a fresh live crop; key covers canvas, version, corner, size and crop hash; canvases with pictures never cached; 32 entries / 4 MiB; small previews still charged heavy.
- **2026-12-15 fixes:** Two planes 0–180°, cut letters, Edit as text new id, L-prism arms, histogram and polygon conventions all hold.

## Checks run

| Check | Result |
| --- | --- |
| `vitest src/mcp-viewer/canvas.build.test.ts` | pass |
| Go `vet` + `test`: mcpserver, boardcatalog, agenttools, questions | pass |
| Vitest: statistics, plane, graph, preview, syntax, solid, parity files | 147 + 90 tests pass |
| `cargo test -p items`, picture solid/connector/plane, `--test compare` | pass (`exam-print` 72 px vs budget 88; `frequencies` 3002 vs 3018) |

Not run: DB-backed Go tests, `server` crate Rust tests, full e2e, live MCP on UAT, Linux picture comparisons.

## Fixes · 2026-12-15

Epo answered "fix all". Every defect and repeated pattern above is fixed on `codex/canvas-exam`, in the commit after `ff831909e`. Values chosen on his behalf are recorded in `human/mcp.md` and `human/frontend/plate-editor.md`.

| Finding | Fix |
| --- | --- |
| 1. Ellipse hides a plane | Plane elements are read one at a time; a record that cannot be read is named ("… could not be checked. Inspect with block_id."). |
| 2. Cut outline goes stale | `carryDiscarded`: an end on a corner follows it through a move, a free deform and Edit as text keeping the corner count; a crease or a second cut keeps the lines whose corners survive, beside the new cut's own; a line whose corner is gone goes. A plain move used to drop the outline outright (`writeMove` rebuilt the part without it). |
| 3. Tangency threshold | Reported only under 10° from tangency; a point within 0.2% of the radius counts as on the circle; hidden elements skipped. |
| 4. Silent cap | Findings first, dimension listings after; past twelve the last line counts what was left out. |
| 5. Preview queue | One preview per user in the two slots; a 20 s wait is the approved busy refusal. |
| 6. Allowance text | `view_pages` says "rate limited with the other heavy calls and uploads"; no number. |
| 7. Angle sizes by hand | `angleScales` in the board catalog, generated for TS, Rust (`ANGLE_SCALES`, `ANGLE_SCALES_TEXT`) and Go (`AngleScale`, `AngleScalesText`); the guides fill it from a template; the question editor's error names the sizes. |
| 8. Polygon title | The dialog reads "Cumulative frequency polygon" while Straight lines is on. |
| 9. Rough dotted connectors | Round caps in the browser and Rust. |
| Test gaps | New fixture `exam-styles` (hatched plane, scaled plane angle, dotted cutaway, title at axis end, narrow/wide hatched bars, straight cumulative polygon, rough dotted connector; 1,262 px against the browser, budget 1,278); `exam-print` loses its three no-op hatch flags. New Go tests for check_drawing, preview turns, check_drawing argument refusals and the preflight's membership/edit/image/card refusals; a Rust agent-writer test for angle sizes, dotted connectors and the new refusal texts; a unit test for carrying the cutaway; an e2e that applies a dotted cut and reads the stored form. |
