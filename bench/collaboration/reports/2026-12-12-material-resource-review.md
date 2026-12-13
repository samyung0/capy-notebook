# Where collaboration spends CPU and RAM

12 December 2026 · Notes, flashcard sets, quizzes and canvases

Keep the current Yrs model. Start with temporary copies during agent work, the size charged for a board trial, and concurrent rebuilds when rooms close. Lowering the memory limit before measuring those peaks could just move latency to swap.

## Scope and evidence

This review uses the working tree of `claude/epic-robinson-d80644` at `788163e32`, including uncommitted picture work. Paths and line numbers below refer to that snapshot. Rust paths without a directory are in `collaboration-rs/crates/server/src`. Local main `5ad6cb503` and the local origin/main reference `f89201e11` both predate the branch's memory budget. The redundant scratch replay and clean-close read exist on both main references too. No server was changed or load-tested for this review.

The branch's `bench/collaboration/reports/2026-12-11-material-memory.md` measures synthetic rooms on the production **hardware**, with no production users. Look at its trimming follow-up as well as its opening table.

| Workload | Measured process memory above idle | Interpretation |
| --- | ---: | --- |
| 50 small notes / 50 sets / 25 quizzes including keys | 6.4 / 12.4 / 15.8 MiB | Roughly 0.13 / 0.25 / 0.63 MiB each |
| Note typed in 293,966 updates, 666,585 stored bytes | 26.1 MiB live, 36.1 peak on unload, 12.3 reloaded | Edit history and peak work matter alongside visible size |
| 20 typical boards reloaded | 0.87 MiB more per room | The encoded board design already pays off |
| 4 MB board, 30 extra readers | 1.4 MiB resident increase, roughly 41 MiB transient | Burst joins and steady readers cost different amounts |
| 4 MB board, about 3,300 updates/s | Up to 153 MiB live until folding | Saturation case. At 43 strokes/s the tested board stayed flat |
| Four large sets / four large quizzes after trimming | 63.1 → 29.3 / 47.2 → 23.5 MiB | Already improved on Epic. The old fixtures exceed today's field caps |
| Large board agent edit | 152.6 → 85.6 MiB peak | Already improved by reading only touched records |

The [December admission measurements](2026-12-02-admission-checks.md) put one character at 2.8 µs for a 1.8 MB note, 1.9 µs for a 300-card set, and a near-limit note paste at 24.6 ms on M1. These are isolated checks. The evidence favors keeping the small edit path and measuring whole-document work separately.

## Priorities

### 1. Account for what is about to be built

**Canvas trials.** A large or near-limit update can require a temporary Yrs document. The 500 MiB work pool charges 25 times committed base plus log bytes (`work.rs:40–96`, `room.rs:1220–1224,4913–4935`). The replica also replays recent edits and tries the incoming update (`board.rs:1805–1822`). A 237-byte seed therefore reserves 6 KiB after rounding even for a large first paste that triggers a trial. This is an accounting example, not a measured allocation.

Include pending, in-flight and fresh bytes once each in the estimate. Compare actual buffered lengths with the existing growth bound in `room.rs:910–940`. Keep the cheap incremental admission path. Measure earlier stores by buffered bytes during large bursts, including the extra database writes. Let cleanup and folds make progress when the pool is busy.

**Admission order.** `memory.rs:223–247` includes active loads and transients when a transient arrives. An incoming load only checks used + loads against share minus reserve. With 100 MiB share, 20 reserve and 50 used, a 45 MiB transient followed by a 20 MiB load passes both checks with 115 MiB estimated if usage has not yet risen. Test both arrival orders with the existing fake reader. Require a load to pass both the room ceiling and total ceiling. Count only outstanding work that the memory reading does not already cover where measurable.

The generated production settings are 2,048 MiB RAM, 6,144 MiB share including swap, 1,432 MiB reserve. UAT is 614 / 2,560 / 1,082 MiB (`scripts/env/config.py:243–257`). The resulting 4,712 / 1,478 MiB load ceilings include existing usage. Neither describes how much can stay resident. Record swap-ins and p99 reconnect time before reducing RAM.

### 2. Build one document per agent edit

`edits.rs:849–866` replays the base and rows into a first Yrs doc, encodes it whole and decodes it into another doc to choose a free client ID. Reuse the existing `ydoc::Stored::decode`, `clients` and `replay` pattern from `room.rs:1243–1249` and `board_agent/mod.rs:901–918`. Exclude live and assigned IDs. Preserve durable state, marker handling, undo payloads and pending-update checks.

Then avoid materializing the result twice. For notes, `document_value` already calls `value` (`model.rs:101–105`, `edits.rs:1211–1234`). Reuse the validated value for the stored projection. A set may filter blank cards and needs its own projection. The live path consumes the changes and lets the room project later (`edits.rs:2081–2185`). Skip building disposable projection and asset lists there, keeping all validation and child handling. Measure the two changes separately for live and closed edits, Undo and Redo.

Epic deliberately exempts edits to loaded rooms from new admission. The temporary copy for a live agent edit, sometimes both quiz documents, still costs memory. Instrument it and the live detail read (`edits.rs:662–677`). Queue large builds separately from human edits. Changing when agents can receive a busy response needs a product decision.

### 3. Reduce repeated work on close and on closed files

- **Clean close.** The fold reads and clones the full base before learning no rows qualify (`note_store.rs:946–999`). Under the same lock, return the state conditionally when the relevant log has rows. Preserve hold cleanup, schema checks and the version cutoff even when nothing folds.
- **Dirty close.** Non-board projection and fold run together (`room.rs:7386–7459`). The fold replays the base and rows. A quiz's durable projection can replay both documents too (`projection.rs:403–461`). Bound concurrent background rebuilds before fetching data, coalesce requests for the same durable version, and compare sequential execution for large closes. Avoid pinning whole docs in the waiting queue or holding database locks while waiting. Time until projection catches up is a required metric.
- **Agent-only log growth.** A direct edit reads all rows, appends and projects. Its notification only reaches an existing room (`edits.rs:1501–1535,1572–1577,1616–1628,2616–2633`). The application fold calls are in `room.rs:3424,7402`. Repeated edits without a room or child pass can therefore grow the log and replay cost even with stable visible content. Reproduce with repeated replacements, tracking rows, bytes and edit CPU. If confirmed, coalesce a plain fold at the existing thresholds for idle materials. Recheck room ownership, gaps, schema and version under the lock. Keep IDs and Undo holds. There is no measured incidence yet.

### 4. Separate browser thumbnails from server draws

Notes, quizzes and flashcard sets use small preview JSON written with the material and rendered in the browser. They need no board draw for their list cards. See `openwiki/thumbnails.md:182–211` in the Epic worktree.

A workspace canvas card is drawn by an editor's **browser** after 60 s quiet, within five minutes of ongoing local edits, on eligible leave or on open when stale. `src/features/canvas/useCanvasCardCapture.ts:30–40` encodes the full document and converts it to base64. `src/features/blocksuite/boardPreview.ts:60–77` immediately decodes it for validation. Give this caller a byte-input path and keep the saved-string adapter for other callers. Profile encode, validation, SVG, decode and WebP separately. This saves browser work. It does not shrink the Rust room.

Server-rendered question pictures have a separate cost. Epic allows two child processes, each with a 100 MiB data cap, three seconds to wait and five seconds to draw (`pictures.rs:35–54`). The parent can buffer the body, parse base64, decode images and build child input before a slot is acquired (`http.rs:454–477`, `board_agent/mod.rs:152–167,758–784,843–850`, `pictures.rs:131–146,224–248`). Ten 1 MiB images represent about 13.3 MiB twice in base64 plus 10 MiB twice in binary if all copies coexist. This is a sizing estimate. Move input assembly after slot acquisition first. Bound parent input bytes before buffering, release encoded data promptly and measure concurrent waiting requests with child memory included.

## History, limits and offline behavior

- Notes use ordinary Yrs cleanup plus optional windowed history collection. The recorded UAT decision enables `COLLABORATION_GC_COLLECT` (`human/backend-storage-quota.md:103`). It is opt-in in code. The deployed value was not read. The [storage guide](../../../openwiki/backend-storage-quota.md) reports 716 → 54 KB for extreme churn and 5–12% for ordinary notes. Those are encoded bytes. Preserve reconnect windows, held deletions, drafts, late merges, Undo and lineage checks.
- A workspace canvas keeps encoded state, indexes and a tail. Its fold threshold is limited to 256 KiB or the row trigger (`room.rs:3375–3387`). Folding replays and re-encodes with ordinary Yrs GC. It does **not** run the note-specific collector (`note_store.rs:1021–1044`). Alternating writes to multiple keys leave history. Measure move, resize, multi-select, erase and undo separately. Avoid reseeding IDs while offline copies may still refer to them. Sets and quizzes also lack the note-specific collector.
- Room sync input is limited to 4 MiB. Workspace canvas state including history is capped at 4 MiB. Note and item content limits are 2 MiB, 10,000 nodes and depth 16. The work budgets are 1M steps for boards and 17M for other rooms (`room.rs:48,4269`, `crates/notes/src/limits.rs:21–23`, `crates/ydoc/src/lib.rs:42,516`). A near-cap candidate is measured exactly and a reducing edit can still pass. A size refusal closes the writer's channel. These bounds apply to different representations and do not cap peak RAM.
- A question drawing uses a separate 525 KiB compact JSON limit. Current fields allow 500 cards and 4,000 characters per question text (`server/internal/fieldlimits/fieldlimits.go:77,171,216`). Keep server-busy local editing and existing permission checks intact. No change to conflict handling or permissions is proposed.

## What would justify lowering RAM

First update Epic's `bench/collaboration/scripts/material-memory/run.py:514,521,535,720`. It still uses 1,800 and 600 cards and 12,000-character quiz blocks. Keep the 64 GiB share and lifted update allowances in `compose.yml:32–44` only for attribution. Add a run with real admission settings and legal fixtures.

On a disposable Linux stack, compare each change to the same build without it. Mix ordinary writers, first-paste trials, simultaneous reconnects and closes, agent-only edits, two-document quizzes, picture queues and stale offline drafts. Record parent RSS, cgroup peak including children, swap-in rate, CPU per accepted edit, board work queued and running, p95/p99 join and acknowledgement, fold lag and durable projection lag. Verify convergence, saved content, answer-key isolation, Undo and recovery after reconnect. A lower peak that delays durable work or increases lost edits fails the comparison.
