# ui-design-lab review and landing handoff

**21 December 2026** · Local branch `ui-design-lab` · Last implementation commit `a4bc37fcf` · Reviewed base `origin/main` at `d17d659ba`.

Use the worktree at `/Users/sam/web/capy-notebook/.claude/worktrees/ui-design-lab`. The primary checkout has separate work. This handoff covers the five changes since the last main merge. It supersedes the [17 December handoff](2026-12-17-ui-design-lab-handoff.md) for this branch.

For a different clone, fetch main and use the accompanying incremental bundle. The destination clone needs the history through `d17d659ba`. Use a fresh local branch for review.

```sh
git fetch --no-tags --no-recurse-submodules origin main
git bundle verify ../ui-design-lab.bundle
git fetch ../ui-design-lab.bundle refs/heads/ui-design-lab
git switch -c codex/review-ui-design-lab FETCH_HEAD
```

## Landing scope

The tree at merge commit `2739d0bf4` matches `d17d659ba` exactly. Earlier shared-page SEO, banner previews, artwork resizing, formula paste and array centering are already on main. Review the cumulative diff from main. If cherry-picking, take these five commits in order. The calculated-question commit came from the other session on this same branch.

| Commit | Change | What to check |
| --- | --- | --- |
| `7ab850f6b` | Sandboxed HTML through MCP | Create a note with an `html-embed` fence, replace the block, then read the snippet with `fetch`, `format: "html"` and its `block_id`. Normal fetch shows the caption. Treat source as untrusted. |
| `3e96783a2` | [Calculated quiz questions](../openwiki/question-bank.md#calculated-quiz-questions) | Use the shuffle action, edit variables and the answer key, then try a choice and a number with tolerance. Check that reveal, reload and grading use the same variant, and Study again starts a new run. Public links and quick review use the first example. |
| `9c28003e6` | [Manim films](../openwiki/films.md#quiz-playback-and-agent-authoring) in the editor, shared quizzes and MCP | Link a ready `.cmv` from the same workspace or personal scope in a note, either flashcard face, a workspace canvas card and a quiz stem, group or part. Check playback and the saved still on failure. Keep solutions, banks, question drawing boards and learner answers film-free. |
| `c1349f2d1` | Note banner width, compact inline math and **Outline formula** | Connect to an editable room and change text width. The banner should span the pane. Double-click an inline or display formula, then toggle the outline from its menu. Check the saved border in dark mode and remove it to recover the original TeX. MCP can write `\boxed{…}` directly. |
| `a4bc37fcf` | Interactive molecule uploads via MCP | Follow [the upload guide](../server/internal/mcpserver/guides/uploads.md#interactive-molecules-open-3d). Use `model3d: true` with `material_id`, then place the returned image ID. Check the still and **Open 3D**. The agent packs the preview, normalized coordinates and camera locally. Anyone who can see the model can inspect its coordinates. |

## Integration checks

- Refresh main before landing. At the checked base, main was an ancestor and the dry merge produced the feature tree without conflicts. There are no new migrations, secrets or dependency pins in this diff.
- Keep the Go API, collaboration service, pipeline, frontend and site Worker changes together. If main changes the API or embed catalog, regenerate with `pnpm gen:api:full` after reconciliation and inspect the generated diff. Pay particular attention to quiz serialization, grading and playback since the two sessions touched those paths.
- For an assignment, confirm that submission, regrading and results retain the attempt's concrete values. For films, try both a public quiz and a quiz embedded in a shared note. Verify that unrelated files stay inaccessible. The [films guide](../server/internal/mcpserver/guides/films.md) links the exporter.
- For HTML, re-read the snippet before replacing it. A block's empty `expected_text` cannot detect a concurrent source-only change. For molecules, upload the packed file intact. Re-encoding it as an ordinary image can strip the model.

## Verification

The combined implementation passed TypeScript and the board checker, 203 focused Vitest tests including the site Worker, 53 offline pipeline tests and focused Go tests with disposable Postgres and Redis. The Go gateway test verified model upload and storage for all four destinations. Regenerating OpenAPI, the agent tool contract and all three embed catalogs produced byte-for-byte matches.

The editor suite ran with local mocks. The final smoke run covered both calculated-question cases, the live banner and formula outlines. Earlier focused checks covered chemistry, inline layout, formula selection and both dark and light rendering. A local molecule built with the guide's packer opened in the viewer with matching serialized camera data. The integrated tree passed 111 focused Rust tests for the note catalog, edits, Markdown, quizzes and flashcards. The collaboration server check ran on the film changes before integration with calculated questions. Full CI and deployed UAT smoke testing remain outstanding.

```sh
git fetch --no-recurse-submodules origin main
git status -sb
git diff --check origin/main...HEAD
git diff --stat origin/main...HEAD
git merge-tree --write-tree --name-only origin/main HEAD
pnpm run test:collaboration
pnpm test:go ./internal/embeds ./internal/agenttools ./internal/questions ./internal/materialdoc ./internal/httpapi ./internal/mcpserver ./internal/imagecheck -run 'Test(Generated|Shared.*Films|SignedInReaderPlaysSharedFilms|Film|Guides|Agent|MCP|QuizDocument|Internal|Calculated|ModelPicture|ToolInputsMatch)'
EDITOR_E2E_PORT=5384 pnpm e2e:msw:editor --workers=1 e2e/editor/calculated.spec.ts e2e/editor/equations.spec.ts e2e/editor/editor-settings.spec.ts e2e/editor/formula-opening.spec.ts e2e/editor/chemistry.spec.ts
```
