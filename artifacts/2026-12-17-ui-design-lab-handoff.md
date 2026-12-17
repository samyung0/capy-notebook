# Landing handoff for ui-design-lab

**17 December 2026 · Blocked on two Git conflicts and one duplicate SQL version.** The last implementation commit is `c2995a3ab`. The dry merge used `origin/main` at `af5888a2d` with merge base `8b042bf6d`. The implementation spans 13 branch commits and 257 changed files. No merge, push or deployment was performed for this handoff.

## Pick up the branch

On Sam’s machine, use the existing worktree at `/Users/sam/web/capy-notebook/.claude/worktrees/ui-design-lab`. The parent checkout has other work. The branch is local. The older `claude/ui-design-lab-fixes` is already in main.

On another machine, start in a clean Capy clone with up-to-date main. The incremental bundle includes this handoff. Save it beside the clone and import it under a fresh local branch.

```sh
git fetch origin --no-tags
git bundle verify ../ui-design-lab.bundle
git fetch ../ui-design-lab.bundle refs/heads/ui-design-lab
git switch -c codex/land-ui-design-lab FETCH_HEAD
```

## Resolve before landing

1. Check `git status -sb`, refresh `origin/main` and review `git diff --stat origin/main...HEAD`. Recheck with `git merge-tree --write-tree --name-only origin/main HEAD`. Exit 1 indicated the two conflicts below. Merge the latest `origin/main` into the feature branch before submitting it for landing.
2. In [workers/site/public.ts](../workers/site/public.ts), keep main’s `ROUTE` matching `assets|boards|models` **and** the branch’s separate `THUMBNAIL_ROUTE` for signed workspace thumbnails. Check that both matchers reach token verification. Test both an on-demand 3D model and a workspace thumbnail. Taking either file wholesale loses one of those paths.
3. In [human/agentic-retrieval.md](../human/agentic-retrieval.md), keep both appended decisions about client-side chemistry rendering and the “Auto reindex” label.
4. **Resolve the migration collision even if Git reports a clean merge.** Main’s `0220_extraction_1214.sql` and this branch’s `0220_note_font.sql` coexist on the branch. The [migration planner](../server/internal/store/migration_plan.go) rejects duplicate numbers before tests start. Check the target’s `public.schema_migrations` ledger for the filenames and checksums. Preserve applied migrations. If the note migration is unapplied, use `git mv` to give it the next free version after refreshing main. At the reviewed SHA that was `0224_note_font.sql`. If it has already run, reconcile the ledger history with the deployment owner before renaming anything. Do not edit the ledger to bypass validation.
5. Inspect the automatic merges in `server/internal/store/share.go`, `src/features/questions/QuestionView.tsx`, the generated API files and the lockfile. Main added specialist embeds. Verify that image-only prompts, linked models and answer visibility still work together.

## Behavior to preserve

| Area | Acceptance check |
| --- | --- |
| Practice answers · `c2995a3ab` | In an app quiz, shared quiz and shared note embed, enter a draft, use **Show answer** beside **Check**, hide it and check later. Reveal fetches one question on demand with `Cache-Control: no-store`. It keeps the draft and changes no score, attempt or mastery. Graded quizzes must reject the read and omit the button. Keep hidden coding cases private. See [quiz_answer.go](../server/internal/httpapi/quiz_answer.go). |
| Notes, films and workspace sharing · `f93e5fb4b` through `2704bd262`, `ee958c8a4` | Confirm the editor’s font choice survives reload and appears on the shared note. Films reserve space before startup. Still slides hide the clock, speed and timeline while multi-slide playback remains usable. Signed-out workspace summaries show the outline and thumbnails. Opening workspace files still requires sign-in. |
| Study · `314bd0aca`, `ee958c8a4` | Check Week in books, Continue, topic trails, attempt results and Analysis by topic. In staff Mastery, a score opens the learner’s topic questions and the practice count opens the group dialog. Check image-only prompts. Assignment management stays on Assignments. |
| Lists · `ee958c8a4`, `8aa245645` | Widen a column in Files, Question banks, Assignments and History. Neighbors keep their widths, the table scrolls horizontally and widths persist. Check reset, long names, sticky headers and To do Shift-selection. |
| Shell · `848d2b2d0`, `0d043ceaf`, `d7eb44985`, `2e2f1efe1` | Check account Settings over the current page, deep links and Back, Chat & editor, the Auto reindex label, and Explore above Settings with a static border. The tour is hidden. |

## Verification

Before integration, formatting, autofix, TypeScript and board checks passed. Focused list checks passed 22 Vitest and 6 browser cases. Practice answers passed 27 Vitest and 7 browser cases, including two rerun after a Vite disconnect. The 360 px answer layout was approved. Focused Go answer and grading tests passed **only in a disposable copy** with the note migration temporarily renumbered. The checked-in branch still fails database setup. Full integrated CI and UAT remain pending.

Run these from the integrated repository root. Docker is required for the Go harness. Review any generated changes before committing.

```sh
pnpm install --frozen-lockfile
pnpm gen:api:full
pnpm run check
pnpm run typecheck:site
pnpm run test:site
pnpm test:go ./internal/store ./internal/httpapi ./internal/materialdoc ./internal/review
pnpm exec vitest run --dir src --maxWorkers=1 \
  src/features/quizzes src/features/questions src/features/study \
  src/features/films src/features/notes/noteFont.test.ts src/share src/api/anonymous.test.ts
EDITOR_E2E_PORT=4557 pnpm run e2e:msw:editor --workers=1 \
  study-week.spec.ts list-columns.spec.ts todo-page.spec.ts quiz-layout.spec.ts \
  shared-quiz-marking.spec.ts share-page-policy.spec.ts settings-phone.spec.ts equations.spec.ts
git diff --check
git status -sb
```

After landing on protected main, wait for CI. UAT is a separate manual **Deploy UAT** workflow using the full landed main SHA. When staging is authorized, follow the [release flow](../openwiki/deployment-runbook.md#0-release-flow-and-branch-policy) and [UAT checks](../openwiki/uat-activation-checklist.md). Repeat the signed-out checks and graded quiz checks against the deployed Worker and API at desktop and 360 px widths.
