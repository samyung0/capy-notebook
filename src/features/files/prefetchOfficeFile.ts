import type { QueryClient } from '@tanstack/react-query';
import { fileQuery, meQuery, workspaceQuery } from '@/api/hooks';
import { AccountState } from '@/api/types';
import { officeFormatOf } from './fileUtils';
import { prefetchOfficeRuntime } from './officeRuntimePrefetch';
import { finishOfficeEntry, prepareOfficeFrame } from './officeStartup';
import { officeViewChunks } from './officeViewChunks';
import { prefetchSourceOpen, prefetchSourceView } from './sourceOpen';

// The route's leave and stay hooks reach the open through this chunk
// (prefetchOffice.ts).
export { keepSourceOpen, leaveSourceOpen } from './sourceOpen';

/** What a route loader hands over (TanStack's loader context). */
interface RouteLoad {
  /** Aborted once the route's match is left. */
  abortController: AbortController;
  /** A hover's preload, not a navigation. */
  preload: boolean;
}

/**
 * Starts a file's open from its route. The View link read starts beside
 * GET /files/{id} (Q875 A); once the row says the file is an Office file, its
 * bytes, the view's code and, for an editor, the edit session and room token
 * beside it (Q608 A), whichever mode the view then shows, so none waits for
 * the page to render. The view and the editor take their parts when they
 * mount (`takeSourceOpen`), another file's view takes the link
 * (`readSourceLinks`); a file a view already shows starts nothing. A hover's
 * preload stops at the file row. Leaving the file stops an open no view took
 * (Q884 A: the routes' leave and stay hooks, `prefetchOffice.ts`), and a load
 * the router abandons while it is still pending starts none.
 */
export function prefetchOfficeFile(
  qc: QueryClient,
  fileId: string,
  { abortController: { signal }, preload }: RouteLoad
) {
  if (preload) return;
  const row = qc.ensureQueryData(fileQuery(fileId));
  // The View read starts beside the row: its link needs none, and its bytes
  // wait for the row to say the file is an Office file.
  prefetchSourceView(
    fileId,
    row.then((file) => {
      if (signal.aborted || !file.hasBytes) return null;
      return officeFormatOf(file) ? 'bytes' : 'link';
    })
  );
  void (async () => {
    const file = await row;
    const format = file.hasBytes ? officeFormatOf(file) : null;
    if (signal.aborted) return;
    if (!format) return finishOfficeEntry(fileId);
    prepareOfficeFrame(fileId, format);
    void officeViewChunks[format]();
    prefetchOfficeRuntime(format === 'pptx');
    // The view mounts once the capability that decides Edit is known. A
    // standalone file (no workspace) is its owner's, who edits it unless
    // their account is frozen (Epo 2026-10-27); one opened from the Trash
    // takes no edits, and no file does while /me says files are view-only
    // (Q853 A).
    if (file.workspaceId)
      void qc.prefetchQuery(workspaceQuery(file.workspaceId));
    const me = await qc.ensureQueryData(meQuery());
    const canEdit =
      !file.trash &&
      me.filesEditable &&
      (file.workspaceId
        ? (await qc.ensureQueryData(workspaceQuery(file.workspaceId)))
            .capabilities.canEditContent
        : me.account?.state !== AccountState.over_quota_frozen);
    if (signal.aborted) return;
    // An Edit frame waits for this answer; a View one has started already.
    prepareOfficeFrame(fileId, format, canEdit);
    prefetchSourceOpen(fileId, canEdit);
  })().catch(() => {
    finishOfficeEntry(fileId);
    // The view reads them itself and reports what fails.
  });
}
