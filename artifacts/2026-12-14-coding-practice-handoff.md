# Coding practice and assignments · review handoff

Review `codex/coding-practice` against `7f20d99f3`, the main commit merged on 2026-12-14 in `6cb4e60f2`. Use `git diff 7f20d99f3...HEAD` to see the feature without main's unrelated UI, film and workspace changes. The last feature commit before the merge was `1acce2f0a`. Inspect the conflict resolutions with `git show --remerge-diff 6cb4e60f2`.

**Start with Java execution, then grading and access control.** Report findings in severity order with file and line, a small reproducer, expected versus observed behavior, and the impact on a student or teacher. Separate verified defects from open questions.

## Intended behavior

| Action | What runs | What leaves the browser |
| --- | --- | --- |
| Student **Run sample tests** | Only the visible sample inputs | No results. Normal draft saving may separately persist the source. |
| Teacher **Check all tests** | Optional sample answer against both lists | No grading request |
| Explicit assignment submission or practice check | Hidden inputs fetched on demand | Source and ordered outputs. Logs and previews stay local. |
| Deadline or assignment close without results | No hidden execution | Retain the saved nonblank source for staff grading. |

**Trust boundary.** A student can inspect hidden inputs and change the reported outputs. The server keeps expected answers private and compares the reported strings. This design explicitly accepts unverified execution. Only hidden tests earn marks, in equal shares rounded down to half marks. A runtime exception or invalid return produces `null`. A valid empty string still counts as a value. Compilation errors produce null outputs for the hidden cases. An unavailable runtime should block a regular submission and preserve the source.

## A quick manual check

Create a TypeScript question with one sample and two hidden cases. Give it one mark. Use `function solve(input: string): string { return input.trim() }` and use hidden cases `" a " → "a"` and `" b " → "B"`. Run the sample with the network panel open, then submit as a student. Expect no `coding-inputs` request on the sample run, one on submission, and a score of 0.5. Repeat with a saved timed attempt that expires after the tab closes. Staff should see the saved code flagged for grading.

Each list accepts 1–20 cases. Each input and expected string allows 2,048 characters. The starter, reference and submitted code each allow 16,384. The 4 MiB limit applies to the whole assignment answer request. It excludes starter code, reference answers and test definitions.

TypeScript type checks run even when Code help is off. JavaScript and compiled TypeScript use QuickJS, and Python uses CPython on WASI. No runner installs packages. Code help loads on demand for these three languages. Java provides syntax highlighting and compiler errors on run.

## Review order

1. **Java runtime.** Start in [java.ts](../src/features/quizzes/coding/java.ts), [javaCompiler.worker.ts](../src/features/quizzes/coding/javaCompiler.worker.ts) and [javaCase.worker.ts](../src/features/quizzes/coding/javaCase.worker.ts). The pinned LiveCodes TeaVM build supports `java.util.Scanner`. The [earlier experiment](../bench/coding/reports/2026-12-14-java.md) used a different build. The compiler uses the general loader and can stay warm for 60 seconds. A fresh worker instantiates the compiled module for each input with a restricted set of imports. Check the hand-written string bridge, refusal of unsupported host access, cancellation, state isolation and resource exhaustion. The two-second deadline and 16 MiB linear memory cap do not bound all WebAssembly GC allocations. A worker alone does not establish isolation. No independent security review or real-device memory measurements have been completed.
2. **Compiler edge case.** In `public static String solve(String input)` inside `public class Solution`, try `if (input.isEmpty()) { while (true) {} } return input;`. The packaged compiler has produced invalid WASM for this form before the execution timer starts. Verify that a runtime failure preserves work and prevents a bogus grade. Compare with `while (input.isEmpty()) {} return "ok";` on inputs `""` and `"next"`. The first should time out and the second should still return `"ok"`.
3. **Grading and privacy.** Follow [CodingRunner.tsx](../src/features/quizzes/coding/CodingRunner.tsx) and [submit.ts](../src/features/quizzes/coding/submit.ts) through [the input routes](../server/internal/httpapi/coding.go) to [comparison](../server/internal/questions/coding.go) and [assignment storage](../server/internal/store/assignments.go). Check a mixed paper, a draft saved just before expiry, a republished quiz and a staff override. Verify that each attempt uses its frozen key and that no learner preview, shared embed, export or graded response includes hidden expected answers or the private sample solution.
4. **Staff MCP access.** [The MCP guide](../openwiki/mcp.md#coding-questions-and-local-regrading) covers authoring via `save_questions` and reading via `get_assignment` with `coding_only: true`. Verify owner/editor access, refusal for running attempts and lossless reconstruction across pages with whitespace and Unicode. Review [classes.go](../server/internal/mcpserver/classes.go) and [coding.go](../server/internal/mcpserver/coding.go). Treat retrieved code as untrusted. Local regrading is a separate staff action.
5. **Editor and collaboration.** Check the [question format](../openwiki/question-bank.md#coding-questions), inline table and JSON switching, pagination and mobile at 360 px. Verify the keys document alone receives hidden cases and the reference. Check that merging main's shared-page hydration behavior into [QuestionRunner.tsx](../src/features/quizzes/QuestionRunner.tsx) kept the coding branch and other question types working.

## Merge and deployment

Main already used protocol 52 for source editors. The merged browser and collaboration server use **client 53, minimum material 53, minimum source 52**. Clients at 52 must reload before editing any material, including quizzes. Source editors at 52 stay compatible. Flag the material client bump in the deploy request. Older material editors will pause between the collaboration server rollout and the site update. See “Client protocol bumps” in the [deployment runbook](../openwiki/deployment-runbook.md). No deployment is part of this review.

Both sets of user decisions were retained in `human/`. OpenAPI and the generated TypeScript files were regenerated from the merged server sources. If the API changes, use `pnpm gen:api:full`.

## Verification

On the merged tree, all 465 Vitest tests passed across 22 files, including the shared quiz runner and client protocol checks. The Go coding checks passed in all four packages against disposable PostgreSQL and Redis. The offline Python MCP check passed. All nine Rust protocol tests passed with `rustc --test` on the protocol module. I stopped a slow full server rebuild, so the Cargo command below remains a follow-up. API regeneration, merge hooks and `git diff --check` passed.

Before the merge, browser checks covered Chromium and WebKit, including the Java workers, sample requests and the submission path with a simulated hidden-input response. Repeat the student and staff flow against the full stack before release. The full repository suite and a deployment were outside this check.

Run the focused checks from the repository root in Bash.

```bash
pnpm test:go ./internal/questions ./internal/httpapi ./internal/store ./internal/mcpserver -run Coding
pnpm test:pipeline:offline pipeline/tests/test_mcp_writes.py -k code_and_case
node_modules/.bin/vitest run --dir src --maxWorkers=1 \
  src/features/collaboration/roomProvider.test.ts \
  src/features/quizzes/QuestionRunner.test.tsx \
  src/features/quizzes/coding \
  src/features/quizzes/{liveQuiz,grade,stillAnswers}.test.ts \
  src/features/quizzes/PartKey.test.tsx \
  src/features/questions/{QuestionCard.test.tsx,QuestionView.test.tsx,validation.test.ts,CodingCases.test.tsx} \
  src/features/notes/export/export.test.ts \
  src/features/study/assignments/{ApproveTab,NewAssignmentDialog,AssignmentSettingsTab,AttemptResults}.test.tsx \
  src/features/study/practice/quizTemplates.test.ts \
  src/mocks/answerKeys.test.ts
```

For the protocol tests in the full collaboration server build, run

```bash
cargo test --manifest-path collaboration-rs/Cargo.toml --locked -p server --bin capy-collaboration protocol::tests
```
