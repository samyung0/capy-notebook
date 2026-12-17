# Office startup review handoff

Review `claude/coding-program-style` against `0ed7a31ab`, the fetched tip of `origin/main` on 17 December 2026. The branch fast-forwarded from `1e50eb26f` by 77 commits. The two commits below separate the evidence from the application changes.

| Commit | Scope |
| --- | --- |
| `99a192154` | Office entry, link hints, Canvas scheduling, viewer handoff and tests |
| `b658159ac` | [UAT and Mac measurements](../bench/app-load/reports/2026-12-17-office-open.md), [startup experiments and Word investigation](../bench/app-load/reports/2026-12-17-office-paths.md), runners and raw data |

Start with `git show 99a192154`. Use `git diff 0ed7a31ab...HEAD` for the complete review. No deployment, backend API, Clerk configuration, storage policy or BetterOffice pin changed.

### Review on another computer

The incremental Git bundle needs the Capy repository with `0ed7a31ab` in its history. From a clone containing that commit, download the bundle beside the checkout and run the following commands. They load the review commits into `FETCH_HEAD` without switching the current branch.

```sh
git bundle verify ../office-startup.bundle
git fetch ../office-startup.bundle refs/heads/claude/coding-program-style
git diff 0ed7a31ab...FETCH_HEAD -- src vite.config.ts vite-office-prefetch.ts
```

## Expected behavior

1. A direct `/files/<id>` or `/workspaces/<id>?file=<id>` open can carry `office=docx`, `office=xlsx` or `office=pptx`. The [HTML hook](../vite-office-prefetch.ts) starts [the small entry](../src/office-entry.ts) while Capy boots. The hint lets the browser load public viewer code. The frame URL carries the parent origin, format and mode. An old link waits for file metadata.
2. [The route loader](../src/features/files/prefetchOfficeFile.ts) starts the authorized signed-link request alongside the file row. The row controls the format and whether to download Office bytes. The host still checks permissions and sends the document after mounting. Opening a viewer early does not remove the wait for authentication or file delivery.
3. [OfficeFrame](../src/features/files/OfficeFrame.tsx) takes the matching iframe once. [The startup module](../src/features/files/officeStartup.ts) uses `moveBefore` to preserve the browsing context. It saves an early initialization message for [the host](../src/features/files/useOfficeRuntime.ts). A browser without atomic moves mounts the frame normally.
4. [AppShell](../src/components/app/AppShell.tsx) defers speculative Canvas downloads during the initial file open. The first Word paint, viewer readiness, an error or leaving the file releases the wait. A non-Office row releases it immediately. Interrupted startup has a 30-second limit. Explicit Canvas navigation and the deck preload remain available.

## Review priorities

| Priority | Exercise | Expected result |
| --- | --- | --- |
| 1. Access and identity | Try a misleading format, denied file, account change during sign-in, or `mode=edit` under a view-only account. | Only the authorized, current viewer gets bytes. No edit session opens for a view-only user. Sender origin, window and protocol checks still apply to a replayed greeting. |
| 2. Frame lifetime | Delay the app script, switch files while loading, leave the route, then reopen. Exercise a runtime error and retry. | A matching early frame has one navigation and one `load-posted`. Stale frames, listeners and pending downloads should go away. Check the mode-mismatch path for wasted engine downloads. |
| 3. Links and navigation | Open from the file list, dashboard, recents, chat citation, Trash, or a moved file. Try old URLs, a PDF and the 360 px fallback. | A known Office filename supplies a hint. Page, fullscreen, mode and file identity survive where applicable. A missing or wrong hint cannot determine the final viewer. |
| 4. Scheduling | Open an XLSX on a constrained connection and immediately switch to Canvas. Compare with a normal dashboard load. | Speculative board traffic waits during the workbook open. User navigation proceeds immediately. Check memory during the overlap with the shell and first Canvas paint after the switch. |

Report findings by severity with a file and line, reproduction steps, expected and observed behavior, and any relevant timing marks.

## Word layout reuse

Investigation only. The [Word viewer](../src/office-runtime/DocxViewer.tsx) can report ready before the last [compression slices](../src/office-runtime/docxPages.ts) finish. Leaving can cancel those slices. Reopening a document with cached bytes can still require layout. A completed record was reused in three consecutive local trials after waiting for the cache index. Verify both host `kept-read` and frame `kept` marks. Users can leave immediately.

The earlier Mac results showed faster completion with reuse and no clear first-page improvement. Before changing the cache, count exits during compression separately from exits during layout and skipped storage writes. Keep closed viewers and their workers disposable.

## Verification and remaining work

- The merged checkout passed 199 focused tests in 24 suites, TypeScript project checks and the board typecheck. The Office runtime uses the pinned BetterOffice commit `10e36a28f`.
- Before the merge, all eight Chromium cases passed on a production-mode build. They cover one frame and one load per format, the standalone greeting before app boot, stale hints, fallback at 360 px, a Canvas transition and Word reuse. A separate view-only check opened an Edit URL as View and confirmed the frame disappeared on switching to Canvas.
- The post-merge browser rerun stopped during the Vite build after 12 minutes under heavy Mac memory pressure. No Chromium case ran in that attempt. The Office source and test files match the earlier checkout byte for byte. The surrounding application advanced by 77 commits, so a fresh browser run on a larger machine remains useful.
- The Chromium harness uses real Office engines on two localhost origins with mocked sessions and editing disabled. MSW suppresses speculative Canvas traffic. This covers navigation and viewer behavior. Use an authenticated build to check real network scheduling, account transitions, editing when enabled, and Safari or Firefox behavior.
- The earlier Mac experiment saved a median 1,560 ms per paired workbook open by delaying Canvas in three pairs. This is a small prototype result. The merged branch has no measured UAT speedup yet. Keep Mac and UAT-host results separate because of the Mac proxy and the host's CPU limits.

### Reproduction

With dependencies installed and the pinned submodule initialized, run the commands below in Bash or Zsh. See the [Office harness](../bench/editor/scripts/startup.office.ts) and the [measurement guide](../bench/app-load/README.md#office-startup-experiments).

```sh
pnpm run office:prepare
pnpm bench:office startup.office.ts --workers=1
pnpm exec vitest run --dir src --maxWorkers=1 \
  src/features/files/{officeStartup,prefetchOffice,prefetchOfficeFile,officeRuntimeConfig,officeRuntimePrefetch}.test.ts \
  src/features/files/{fileUtils,FileItem,useOfficeRuntime,sourceOpen}.test.ts \
  src/features/files/{DocxView,SheetView,FileViewer,ItemsList}.test.tsx \
  src/features/materials/{openItem.test.ts,CenterContentHeader.test.tsx} \
  src/features/canvas/canvasPrefetch.test.ts src/office-runtime/{docxPages.test.ts,DocxViewer.test.tsx} \
  src/lib/sourceCache.test.ts src/components/app/AuthProvider.test.tsx \
  src/features/{workspace/WorkspaceDashboard,workspace/CreateFilePanel,mcp/CallText}.test.tsx \
  src/routes/AccountChat.test.tsx
```

For a production comparison, alternate the base and candidate on the same files, connection and cache state. Separate cold and warm opens. Record navigation to first content, plus `open`, `links`, `base`, `runtime-initialized`, `load-posted`, `painted` and `ready` under `capy:office:`. Check the frame's own navigation time because the host can receive its saved greeting later. Compare DOCX first paint separately from all-pages ready.
