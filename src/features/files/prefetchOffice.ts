import type { QueryClient } from '@tanstack/react-query';
import { finishOfficeEntry, keepOfficeEntry } from './officeStartup';

/** Whether a route asked for the open's code (before then nothing started). */
let requested = false;

/** An Office file's open (its view's code, the source session and the room's
 * socket), its code loaded by the first route that opens a file, so Yjs and the
 * room code stay out of the app's entry (Q908). The route loaders start it
 * first and never await it; a hover's preload loads the code too (the prefetch
 * itself skips a preload), and a failed load leaves the view to read the file
 * itself, as a failed prefetch does. */
export function prefetchOffice(
  qc: QueryClient,
  fileId: string,
  load: { abortController: AbortController; preload: boolean }
) {
  requested = true;
  import('./prefetchOfficeFile')
    .then(({ prefetchOfficeFile }) => prefetchOfficeFile(qc, fileId, load))
    .catch(() => {
      if (!load.preload) finishOfficeEntry(fileId);
    });
}

/**
 * Leaving the file stops the open its route started that no view took, its
 * link read and download included (Q884 A): the router aborts a loader's
 * signal only while its load is still pending, never once it has run, so the
 * routes' `onLeave` (the file the route left) and `onStay` (the file it names
 * now, if any) tell the open instead.
 */
export function leaveOfficeFile(fileId: string | undefined) {
  if (fileId) finishOfficeEntry(fileId);
  if (!(requested && fileId)) return;
  import('./prefetchOfficeFile')
    .then(({ leaveSourceOpen }) => leaveSourceOpen(fileId))
    .catch(() => undefined);
}

export function stayOnOfficeFile(fileId: string | undefined) {
  keepOfficeEntry(fileId);
  if (!requested) return;
  import('./prefetchOfficeFile')
    .then(({ keepSourceOpen }) => keepSourceOpen(fileId))
    .catch(() => undefined);
}
