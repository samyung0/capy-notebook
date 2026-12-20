# Flashcard figures review and landing handoff

> **Landing note (coordinator, 2026-12-18).** This branch did not land as written below. Epo decided cards hold only fixed visuals, so the charts, plots and graphs on card faces were removed on `claude/flashcard-figures-land` and replaced by one picture or one Manim film per face: pictures on both faces (a chemistry structure keeps Open 3D), films shown as a still that opens a dialog to play, `backImage` in MCP's `save_flashcards`, and client protocol and material minimum 59. The decisions are the 2026-12-18 lines in `human/frontend/plate-editor.md`, `human/study-progress.md`, `human/backend-storage-quota.md`, `human/authorization-permissions-lifecycles.md`, `human/question-bank.md` and `human/mcp.md`; the built behaviour is in `openwiki/films.md` ("In notes and on the canvas") and `openwiki/frontend/plate-editor.md`. The review priorities and commands below describe the figures version and are kept as its record (`flashcard-figures.spec.ts` is now `flashcard-visuals.spec.ts`).

**18 December 2026 · Local branch `codex/flashcard-figures`.** Work in `/Users/sam/.codex/worktrees/896e/capy-notebook`. The implementation is `21631f3b4`, based on the specialist embeds head `5f0f743bd`. Merge `5f5a1dd82` brings in `origin/main` at `9bac9c81a`, including the chemistry review fixes. The following commit adds this handoff. No push, PR, deployment or change to main.

## Pick up the branch

Review the cumulative diff from main. All four merge conflicts were in documentation. Both branches’ decisions survived in `human/frontend/plate-editor.md` and `human/study-progress.md`. The OpenWiki permissions and test catalog entries keep both public quiz answer reveal and visual-only flashcard study.

```sh
git status -sb
git diff --stat 9bac9c81a...HEAD
git diff --check 9bac9c81a...HEAD
git fetch origin main
git merge-base --is-ancestor origin/main HEAD
```

If main has advanced, integrate it on the feature branch and repeat the checks before landing. Leave the main and specialist worktrees and the MSW server on port 4528 alone.

For another machine, copy the incremental bundle beside a clean clone containing `9bac9c81a`. Import it in a separate checkout.

```sh
git bundle verify ../flashcard-figures.bundle
git fetch ../flashcard-figures.bundle refs/heads/codex/flashcard-figures
git switch -c codex/land-flashcard-figures FETCH_HEAD
```

## Review priorities

1. **Concurrent edits and quota.** Compare [the live set](../src/features/flashcards/liveSet.ts), [Rust projection](../collaboration-rs/crates/items/src/flashcards.rs) and [Go validation](../server/internal/materialdoc/document.go). Each face keeps collaborative text and one optional visual. A front picture and a native figure compete for the same live `image` slot. Plain JSON uses either `image` or `frontFigure`, plus optional `backFigure`. Try two offline writers adding different front visuals, then reconnect, save and reload. Check a concurrent back edit survives. Chart and graph edits are live, plots publish on Save. Figure edits check the full projected size. Text keeps its incremental check and the 200/1,000 character limits. Check a large set near the 500-card limit for typing latency and lazy rendering.
2. **Study and review.** A visual on either side qualifies a card for study, even with both texts empty. Blank placeholders stay out. Check private study, anonymous study, attempts and review results. [CardHash](../server/internal/review/review.go) preserves text-only hashes. **Existing picture cards incur the one-time review reset Sam accepted.** Replacing a picture by asset ID, changing text, data, labels or geometry resets the affected card. Changing presentation such as gridlines, line weight or label offsets keeps its schedule. Check that mathematical markings and visibility still count.
3. **Layout and interaction.** At 360 px, check Edit and Preview tabs and a centred note prompt. From 768 px the fields and preview sit side by side. Tapping a chart, plot or graph enlarges it without flipping. Try the rest of the card, keyboard focus, and the bottom-centred Open 3D control. Only opening a model should fetch its companion. Grid figures get up to 224 px, note figures use 70% of deck width clamped to 128–304 px, and practice adjusts from 288 px to fit. New canvas sets use 400 × 500 with visuals and 400 × 340 for text alone. Existing placements keep their dimensions. [Older previews](../openwiki/thumbnails.md) only know about the first front picture until a content save refreshes them.
4. **Copies and permissions.** Clone a shared set, export an embedded set from a note and check both faces in order. Check that a signed-out viewer sees the figures without owner progress and loses picture access after revocation. Verify that [MCP](../openwiki/mcp.md) can read figures and update text without replacing a figure. No new tool permission or database migration is required.

This slice covers charts, plots and graphs on both faces. Photos and linked models remain front-only. Tables, formulas, drawing canvases, native solids and agent figure authoring are deferred. TSV recovery remains text-only.

## Verification on the merge

API generation and translations reproduced cleanly. App, board and site type checks passed with the existing 118 pinned BlockSuite diagnostics excluded. The focused runs passed 87 frontend tests, 68 site tests, 102 Rust tests, 34 offline Python tests, three filtered Go packages and five Chromium MSW scenarios. The Rust server room suite compiled. On macOS the site suite initially hit Rollup’s path check through the `/var` symlink. Resolving `TMPDIR` as below fixed the run without source changes.

```sh
pnpm install --frozen-lockfile
pnpm gen:api:full && pnpm run email:compile
pnpm exec tsrs -b --noEmit && pnpm run typecheck:board && pnpm run typecheck:site
pnpm run fonts:picture
cargo test --manifest-path collaboration-rs/Cargo.toml -j 2 -p items
cargo check --manifest-path collaboration-rs/Cargo.toml -j 2 -p server --test rooms
pnpm test:go ./internal/materialdoc ./internal/review ./internal/store -run 'Test.*(Card|Flashcard|Anonymous|Clone|Review|Preview|Study)'
pnpm test:pipeline:offline pipeline/tests/test_mcp_tools.py pipeline/tests/test_mcp_writes.py
pnpm exec vitest run --maxWorkers=1 src/features/flashcards src/features/canvas src/features/notes/export/export.test.ts src/features/materials/document.test.ts src/features/study/ratings.test.ts src/features/quizzes/parity.test.ts src/features/materials/MediaAssetView.test.tsx src/lib/modelPicture.test.ts
TMPDIR="$(realpath "${TMPDIR:-/tmp}")" pnpm test:site --maxWorkers=1
EDITOR_E2E_PORT=4568 pnpm e2e:msw:editor flashcard-figures.spec.ts chemistry.spec.ts appearance.spec.ts note-preview.spec.ts drawing-board.spec.ts --grep 'a flashcard fetches|a chart and a plot|the flashcard grid|one embedded card|a placed set fills' --workers=1 --timeout=120000
```

## Before release

- Full CI, live collaboration tests, large-set performance measurements and deployed UAT checks remain open. MSW uses mock storage. Exercise quota rejection, public access revocation and reconnects against the real services.
- Coordinate the Go API, Rust collaboration service, web client, share Worker and pipeline. Ensure both servers accept the new card shape before clients write figures. Test an older offline client reconnecting to a changed set before relying on mixed versions or rolling back a writer.
