import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

import { applyOwnUpdate, applySavedSource } from './sourceState';

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** A text room's saves: the first row whole, then the edits after it. */
function savedRows() {
  const room = new Y.Doc();
  const text = room.getText('source');
  text.insert(0, 'hello');
  const rows = [Y.encodeStateAsUpdate(room)];
  for (const edit of [' world', '!']) {
    const before = Y.encodeStateVector(room);
    text.insert(text.length, edit);
    rows.push(Y.encodeStateAsUpdate(room, before));
  }
  return rows.map(base64);
}

describe('applySavedSource', () => {
  it('applies the rows saved over a state in order, or alone', () => {
    const [first, ...later] = savedRows();
    const doc = new Y.Doc();
    applySavedSource(doc, { state: first, stateRows: later });
    expect(doc.getText('source').toString()).toBe('hello world!');
    const rowsOnly = new Y.Doc();
    applySavedSource(rowsOnly, { state: null, stateRows: [first, ...later] });
    expect(rowsOnly.getText('source').toString()).toBe('hello world!');
  });
});

describe('applyOwnUpdate', () => {
  it('keeps the client id the room assigned when an edit under it arrives', () => {
    // The Office editor's replica writes under the session's id (Q213).
    const doc = new Y.Doc();
    const replica = new Y.Doc();
    replica.clientID = doc.clientID;
    replica.getText('source').insert(0, 'typed');
    const origin = Symbol('replica');
    let local: boolean | undefined;
    doc.on('update', (_update, from, _doc, transaction) => {
      if (from === origin) local = transaction.local;
    });
    applyOwnUpdate(doc, Y.encodeStateAsUpdate(replica), origin);
    expect(doc.clientID).toBe(replica.clientID);
    expect(local).toBe(true);
    expect(doc.getText('source').toString()).toBe('typed');
  });
});
