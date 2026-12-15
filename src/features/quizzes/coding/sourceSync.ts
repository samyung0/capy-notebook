import {
  EditorState,
  type Text,
  Transaction,
  type TransactionSpec,
} from '@codemirror/state';
import { passesCap } from '@/api/mergedCap';
import { textChange } from '@/features/collaboration/yText';

/** `value` arriving from outside the editor (a co-author's merged typing,
 * Epo 2026-12-15) as the one change it makes, so the caret maps past it and
 * stays where it was; none when the editor already holds it. */
export function outsideEdit(
  state: EditorState,
  value: string
): TransactionSpec | undefined {
  const changes = textChange(state.doc.toString(), value);
  return (
    changes && {
      annotations: [
        Transaction.remote.of(true),
        Transaction.addToHistory.of(false),
      ],
      changes,
    }
  );
}

const chars = (doc: Text) => Array.from(doc.toString()).length;

/** Stops this author's typing from lengthening the text past `max`
 * characters (`onLong` tells whether it did); edits that do not lengthen one
 * a merge took past it still go (Epo 2026-11-22). An outside edit always
 * lands: merged text may pass the cap (twice at most), and refusing it would
 * leave the editor short of the text, so the next save here would write the
 * co-author's characters away. */
export const sourceCap = (max: number, onLong: (long: boolean) => void) =>
  EditorState.changeFilter.of((tr) => {
    if (!tr.docChanged || tr.annotation(Transaction.remote)) return true;
    const valid =
      tr.newDoc.length <= max ||
      !passesCap(chars(tr.newDoc), chars(tr.startState.doc), max);
    onLong(!valid);
    return valid;
  });
