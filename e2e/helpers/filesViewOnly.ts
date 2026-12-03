import { test } from '@playwright/test';
import { FILES_EDITABLE } from './filesEditable';

export { FILES_EDITABLE } from './filesEditable';

/** The skip reason of every e2e test that edits a file while files are
 * view-only. */
export const FILES_VIEW_ONLY = 'File editing is off (Q853 A)';

/** Skips the test, describe block or file it is called in (or the rest of
 * the test) while files are view-only. */
export function skipWhileFilesViewOnly() {
  // biome-ignore lint/suspicious/noSkippedTests: files are view-only (Q853 A).
  test.skip(!FILES_EDITABLE, FILES_VIEW_ONLY);
}

/** Skips a check of the view-only refusals once files are editable again. */
export function skipWhileFilesEditable() {
  // biome-ignore lint/suspicious/noSkippedTests: those checks need view-only files.
  test.skip(FILES_EDITABLE, 'files are editable');
}
