import { EditorState } from '@codemirror/state';
import { expect, it, vi } from 'vitest';
import { outsideEdit, sourceCap } from './sourceSync';

// Epo 2026-12-15: a co-author's typing merges into the starter, so it reaches
// the editor as their change alone and the caret stays where it was.
it('keeps the caret in place and lets a co-author pass the cap', () => {
  const onLong = vi.fn();
  const state = EditorState.create({
    doc: 'line1\nline2',
    extensions: sourceCap(20, onLong),
    selection: { anchor: 11 },
  });
  const value = 'line1 A' + 'x'.repeat(30) + '\nline2';
  const edit = outsideEdit(state, value);
  if (!edit) throw new Error('no edit');
  const next = state.update(edit).state;
  expect(next.doc.toString()).toBe(value);
  expect(next.selection.main.head).toBe(11 + 2 + 30);
  expect(outsideEdit(next, value)).toBeUndefined();
  // This author's own typing still stops at the cap.
  expect(next.update({ changes: { from: 0, insert: 'y' } }).state.doc).toBe(
    next.doc
  );
  expect(onLong).toHaveBeenLastCalledWith(true);
  // Past the cap, an edit that does not lengthen it still goes.
  const shorter = next.update({ changes: { from: 7, to: 8 } }).state;
  expect(shorter.doc.length).toBe(next.doc.length - 1);
  expect(onLong).toHaveBeenLastCalledWith(false);
});
