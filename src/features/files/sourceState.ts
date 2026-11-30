import * as Y from 'yjs';

import type { SourceSession } from '@/api/types';

export function decodeSourceState(state: string): Uint8Array {
  return Uint8Array.from(atob(state), (character) => character.charCodeAt(0));
}

/** Applies a source's saved updates to `doc` in one transaction: its state,
 * then the rows saved over it in order (delta saves); none when nothing is
 * saved (seed(base)). */
export function applySavedSource(
  doc: Y.Doc,
  session: Pick<SourceSession, 'state' | 'stateRows'>,
  origin?: unknown
) {
  const updates = [
    ...(session.state ? [session.state] : []),
    ...(session.stateRows ?? []),
  ].map(decodeSourceState);
  doc.transact(() => {
    for (const update of updates) Y.applyUpdate(doc, update, origin);
  }, origin);
}

/** Applies an update written under `doc`'s own client id elsewhere (the
 * Office editor's replica, an IME draft) as this document's own change. Yjs
 * marks every applied update remote, even inside an outer transaction, and
 * moves a document to a new client id when its own id arrives in a remote
 * one; the room admits a session's changes only under the id it assigned
 * (Q213), so the document keeps it. */
export function applyOwnUpdate(
  doc: Y.Doc,
  update: Uint8Array,
  origin?: unknown
) {
  doc.transact((transaction) => {
    Y.applyUpdate(doc, update, origin);
    transaction.local = true;
  }, origin);
}
