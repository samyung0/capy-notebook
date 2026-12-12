# Capy Notebook

PROJECT STATUS: UAT DB up, INGEST DB up (question bank and knowledge base), NO PROD DATA OR USER

Capy Notebook is an AI notebook where users can can upload files and study through curated routines and study tools. We want to address the shortcomings of other notebook apps such as NotebookLM, Recall, Copilot Notebooks:

- Lack of helpful tools and study routines that promotes learning behaviors
  - No one reads an AI-generated text-dense summary markdown file
  - The app doesn't know what the user is struggling with
- No support for collaboration
  - Studying with friends is fun, and it makes us want to study more

Here is what I want Capy Notebook to be:

- a web application (working on), a mobile application on both android and ios with additional feature supporting pen writing and drawing (not working on)
- a fast and performant application on all platforms, audits for performance regressions, latency testing, stress testing should be made frequently to ensure the user experience is smooth
- offline-ready (an item to be worked on), certain features of the app should not always fail if requests to server fail.
- a foundation for a future platform catering for an entire school's operations: teachers and students study in the platform together, move mundane tasks like sending notices, grading assignments, posting scores etc. into the platform. The current application should provide the capabilities to achieving that: Rag pipelines, storage, AI capabilities, file managements, orchestrations, etc.
- Avoid retry mechanisms for endpoint calls that can be easily-retried by users. Some components which should have retries are e.g. parsing and ingest

IMPORTANT:
The Netcup ingest host runs parser and ingest workloads for production, UAT,
and local development. We plan to separate those environments when the budget
allows it.

## Small Glossary

Understand the following terms so we can communicate on the same page:

- **user** means the person using the application
- **we, us, developers** means the persons developing the application
- **operators, IT support** means persons who can make use of the ops dashboard (this includes the persons developing application)
- **provider, llm provider** means the company or platform which are providing llm services through proprietary hardware computes (they own the compute/hardware AND the training process), e.g. OpenAI, Anthropic, Deepseek
- **llm routers, llm hops** means the companies or platform which they serve models across providers or redirects to platforms that do that (usually with a different request/response shape than the original provider due to unification across endpoints), e.g. OpenRouter, DeepInfra
- **compute providers, cloud providers** means companies or platform which mainly sells compute services and may or may not provide llm services as well, e.g. Digital Ocean, Nebius, Modal


## Coding Rules

- Read `human` skill for coding tasks.
- Keep things simple. Do not preserve existing complexity just because it already exists.
- For betteroffice, plate editors and any editor related code, more machinery is fine as long as speed, performance and latency is prioritized, do throrough optimizations.
- Make tests focused. In most cases you don't need check that wrong behaviors don't happen, test for the positives.
- Comments are good way to clarify functionality and how code is used, but dont comment every line, make it concise.
- Clean up dead codes and test cases if the changes deprecate it.
- Avoid using type `any` unless absolutely necessary. Inferring types is good.
- Avoid setting defaults and fallbacks without a human signoff, sometime failing explicitly is better than assigning a wrong behavior.
- Use `rg` over `grep` and `bunx` (over `npx`) if available

## Documentation - OpenWiki (`openwiki/`)

Mandatory to read when the task touches that domain. Prefer the listed file over guessing from code alone.

| When you need…                                                                                                                                                        | Read                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Roles, share visibility, who can mutate what, account states (`over_quota_*`, suspension, deletion), **who pays** for storage, upload/blob cleanup policy             | `[authorization-permissions-lifecycles.md](openwiki/authorization-permissions-lifecycles.md)` |
| How quota bytes are accounted (`user_storage` / deltas), plan limits, material size/shape bounds, Yjs history growth, reservation/clone gating math                    | `[backend-storage-quota.md](openwiki/backend-storage-quota.md)`                               |
| Ingest → index → hybrid search → chat agent / generate workflows, citations, clone/teardown                                                                           | `[agentic-retrieval.md](openwiki/agentic-retrieval.md)`                                       |
| The MCP server for outside agents: its hosts and own chain, Clerk OAuth tokens and their checks, the app API's refusal of OAuth tokens, `mcp_connections` (revoke, reconnect, 30-day lapse), tools as in-process requests | `[mcp.md](openwiki/mcp.md)`                                                                   |
| Chat decks: ppt-master in the retrieval image, create_deck/write_slide, the stored PPTX (`/api/internal/files`), figures and credits, main-format preference              | `[decks.md](openwiki/decks.md)`                                                               |
| Films: user-exported ManimGX scenes (`.cmv`), the exporter in samyung0/cmv-manim, the upload check (`cmvfile`), drawn films on ManimGX's vendored player, video films as MP4 | `[films.md](openwiki/films.md)` |
| List-card thumbnails and previews: `thumbs/` keys and their blob lifecycle, hour-stable presigned links and their access rule, the ingest page-1 render, material `preview` JSON | `[thumbnails.md](openwiki/thumbnails.md)`                                                     |
| The embed catalog: every element type a document may hold, embed kinds (chart, plot, graph, HTML, Mermaid, embedded quizzes and sets) and their names per layer, storage classes, the generated JSON/TS/Rust files | `[embeds.md](openwiki/embeds.md)`                                                             |
| Plate/Yjs editor, collab tokens/modes (`view`/`edit`; no commenter role), checkpoints, projections, comment anchors, AI previews                                               | `[frontend/plate-editor.md](openwiki/frontend/plate-editor.md)`                               |
| The shell without a top bar, the styles (capy, notion: shared palette, own control heights) and the Normal/Pill corner setting, the Theme drawer, the painted page frame (patterns, colours, storage, pre-paint) and Sync of the look across devices (`/api/me/customization`, the `customization` stream event) | `[frontend/appearance.md](openwiki/frontend/appearance.md)` |
| Frontend error surfaces, query/mutation defaults, boundaries, offline/streaming behavior, and error test tooling                                                      | `[frontend/error-handling.md](openwiki/frontend/error-handling.md)`                           |
| Trace ids, structured logging, Sentry/PostHog wiring, LLM + parse metering (`usage_events`, credits reserve/settle), rate limiting, operator access                   | `[observability-metering.md](openwiki/observability-metering.md)`                             |
| Manual setup outside this repo: DNS, Cloudflare rules (including the app hosts' tunnels), origin lockdown, B2 bucket/CORS/lifecycle, Sentry, PostHog, ingest host, operator grants | `[deployment-runbook.md](openwiki/deployment-runbook.md)`                                     |
| Which deployment secrets to rotate, how often and in what order (no-downtime, grace-window, shared and data-bound keys), and what to do after a leak | `[secret-rotation.md](openwiki/secret-rotation.md)`                                           |
| What to verify after a UAT deploy: stack health, Clerk/Stripe webhooks, the per-developer dev hostname, quota and bucket sanity, error reporting                       | `[uat-activation-checklist.md](openwiki/uat-activation-checklist.md)`                          |
| Editor Playwright budgets, the manual `Performance` workflow, snapshot compare vs last successful run                                                                 | `[editor-perf.md](openwiki/editor-perf.md)`                                                   |
| Shared question format, bank editing/assets/roles, quiz grading, local question generation and publication                                                            | `[question-bank.md](openwiki/question-bank.md)`                                              |
| Per-user study progress, FSRS review state and item hashes, Study tab/Continue/Quick review, review sessions, Learning's Overview and topic labels, study lifecycle and access        | `[study-progress.md](openwiki/study-progress.md)`                                            |
| Inventory of Vitest / Go / Python / Playwright / Cloudflare tests with one-line descriptions                                                                          | `[test-catalog.md](openwiki/test-catalog.md)`                                                 |
| Repository-wide adversarial review, source/UAT workflows, gates, artifacts, Strix, and the `$review-repository` skill                                                  | `[review-automation.md](openwiki/review-automation.md)`                                       |

Cross-links: plate-editor defers structural ACL to authorization and editor perf checkpoints to editor-perf; authorization defers accounting internals to storage-quota; agentic-retrieval defers material quota/authz to authorization and test inventory to test-catalog; observability-metering owns the second budget (inference/GPU) and defers byte accounting to storage-quota. editor-perf defers file inventory to test-catalog and save-cycle render rules to plate-editor. uat-activation-checklist only verifies; every step it checks is set up in deployment-runbook.

## Verification and Cleanup

### Formatting

- run `pnpm run fmt` and `pnpm run fix` to fix and format codes after frontend changes
- run `pnpm run fmt:go` to format golang sever codes
- run `pnpm run fmt:py` to format python codes in pipeline

### Tests

- Use the test scripts in the root `package.json` when available; they set up the required test harnesses. For example, run `pnpm test:go` instead of `go test` directly.
- Update `test-catalog.md`
- Prefer `e2e:slow` on local machines, it uses only one worker and does not drain resources.

## Benchmarks (`bench/`)

All performance, capacity and model-quality measurement lives under `bench/`, one
directory per family. Read [`bench/README.md`](bench/README.md) before running or
changing any of them.

| Family          | Measures                                                                         | Runs in CI |
| --------------- | -------------------------------------------------------------------------------- | ---------- |
| `bench/collaboration` | Many peers typing with reconnects in one Office and one Plate room: convergence, lost updates, latency (`pnpm bench:stress`); update rates one user's editing sends (`pnpm bench:rates`); a board's live Yjs state against its saved size, per kind of work (`pnpm bench:growth`) | Yes, manual (stress) |
| `bench/editor`  | Editor open cost, typing latency, save cycle, scroll FPS (`pnpm bench:editor`); the drawing board's open, pan, zoom, pen and typing (`pnpm bench:canvas`) | Yes        |
| `bench/share-pages` | Shared pages on deployed UAT: Lighthouse paint, shift, blocking and bytes; Workers Cache hits (`pnpm bench:share-pages`) | Yes, manual |
| `bench/clone`   | A single file clone's row and saved-edit copy against its index copy (`bench/clone/scripts/run.sh`) | No, Docker |
| `bench/gateway` | Go gateway capacity under replayed signed-in sessions with their event streams, uploads and paged lists: per-route and per-page latency, CPU, pooled-connection waits (`bench/gateway/scripts/step.sh`) | No, bench host |
| `bench/parity`  | Office feature parity per format against Google's apps: tested view/edit/save/collab statuses, ranked remaining work, living `PARITY-<FMT>.md` reports (`python3 bench/parity/scripts/parity.py`) | Yes, `--check` |
| `bench/parsers` | Ingest-host parser accuracy, OCR modes, concurrency, worker memory and OOM        | No, VM     |
| `bench/grading` | Small local models against the production quiz-grading rubric, native and browser | No         |
| `bench/manim`   | ManimGX scenes as CMV films (drawn or H.264 video, smaller kept): size, fidelity, decode, playback cost | No         |
| `bench/rag`     | Live retrieval diagnostic plus six frozen retrieval/agent experiments             | No, lab    |

Every family separates `scripts/` (runnable) from `fixtures/` (input data) and
`reports/` (findings and raw run records, never executed). Reports are named
`YYYY-MM-DD-<topic>.md`. Keep new benchmarks inside this layout rather than
adding another location.

## Developer-local tools (`lab/`)

Tools that run on the developer PC and are not measurements: the agentic-loop
playground (`lab/playground`, tests chat and curate turns against a real index)
and the knowledge-base builder (`lab/knowledge`, scraping and per-book ingestion
into the shared library). Each has a README; both read secrets from the ignored
`.env.local`. The playground writes only under its own ignored `local/`; the
builder writes under the ignored `data/` and keeps the committed
`lab/knowledge/books.json` (the manifest of every book it added or published).

## I18n

paraglide is used for internationalization. use paraglide functions to support i18n when appropriate.

## BetterOffice workflow

- BetterOffice's `main` tracks upstream changes. `capy-ci` is the Capy integration branch used for pinning `vendor/betteroffice`.
- Create BetterOffice feature branches from `origin/capy-ci` and rebase them onto the latest `origin/capy-ci` before merging into `capy-ci`.
- Upstream syncs: fast-forward `main` to a fixed upstream commit, merge it into a branch from `origin/capy-ci`, and land that branch without rebasing. If `capy-ci` moved in the meantime, merge it into the branch.
- Update the submodule pin to a reviewed commit on `capy-ci` after merging. Commit the exact submodule SHA in Capy Notebook; builds use that pin.

## Frontend

- When designing a page/making UI change, always check whether the UI looks on different browser size is as expected, if mock does not include the mock for smaller screens and it looks different, screenshot and get developer approval.
- When expecting typed values from user input (e.g. names, descriptions), use the existing input components, use react hook form with the generated zod validators.
- IMPORTANT: react-hook-forms and react-query use proxying for tracking whether state/status changes have subscribers or not, you MUST use destructuring to read the values rather than useXXX().isPending or useXXX().isError
- DO NOT directly import types from `api/gen/model`, instead re-export type in `api/types.ts`. The file allows for subtle changes such as new frontend only fields on top of the auto generated types.
- Normally we should use useFieldArray for array values, e.g. in TagSelect. However sometimes we don't want to display individual error fields for each rendered element if they are too clustered, like in tagSelect, so we use standard control and dedup and format the error correctly before passing to InputError
- Sometimes its ok to use arbitary values instead of canonical values for tailwind, e.g. w-[200px] instead of w-50, in order to prevent element size changing when switching themes.
- DO NOT use template strings NOR variables just to hold classNames for tailwind, use `cn()` to inject conditional themes
- DO NOT use chevron icon for navigational links icon, use navigationback and navigationForward
- Always let larger screens override smaller screen styles, phones are usually less powerful and need to run longer if it needs to pplay more styles
- Never use `tabular-nums`
- Use buttons with borders for actions on the same page and for links/spa links alike, potentially with a navigationForward icon on links; do not use underlined buttons
- Smallest support device screen is `360px` in width

## Final Remarks

- If a rule here fights the work you are trying to do, say so explicitly and get a human sign-off before breaking it.
