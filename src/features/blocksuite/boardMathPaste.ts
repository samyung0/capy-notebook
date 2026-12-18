import { ClipboardAdapter } from '@blocksuite/affine/shared/adapters';
import { Clipboard, StdIdentifier } from '@blocksuite/affine/std';
import {
  type ExtensionType,
  nanoid,
  type SliceSnapshot,
} from '@blocksuite/affine/store';
import { formulaClipboard } from '@/features/materials/formulaClipboard';
import type { MathTextToken } from '@/features/questions/parseMathText';
import { LATEX_MAX } from './boardData';

/** A board note holds inline LaTeX runs. Give each display its own paragraph
 * instead of importing affine:latex, which the board catalog cannot show. */
function paragraphs(tokens: MathTextToken[]): SliceSnapshot['content'] {
  const content: SliceSnapshot['content'] = [];
  let delta: { insert: string; attributes?: { latex: string } }[] = [];
  const flush = () => {
    if (!delta.length) return;
    content.push({
      children: [],
      flavour: 'affine:paragraph',
      id: nanoid(),
      props: {
        text: { '$blocksuite:internal:text$': true, delta },
        type: 'text',
      },
      type: 'block',
    });
    delta = [];
  };
  for (const { type, value } of tokens) {
    if (type === 'text') {
      value.split('\n').forEach((insert, i) => {
        if (i) flush();
        if (insert) delta.push({ insert });
      });
    } else {
      if (type === 'display') flush();
      delta.push(
        value.length <= LATEX_MAX
          ? { attributes: { latex: value }, insert: ' ' }
          : { insert: value }
      );
      if (type === 'display') flush();
    }
  }
  flush();
  return content;
}

/** Both the canvas and a caret inside a note read the same slice through
 * BlockSuite's paste pipeline, including its selection and undo handling. */
class BoardClipboard extends Clipboard {
  override readFromClipboard(data: DataTransfer) {
    if (!data.getData('text/html').includes('data-blocksuite-snapshot')) {
      const tokens = formulaClipboard(data);
      if (tokens) {
        const snapshot: SliceSnapshot = {
          content: paragraphs(tokens),
          pageId: this.std.store.id,
          type: 'slice',
          workspaceId: this.std.store.workspace.id,
        };
        return {
          [ClipboardAdapter.MIME]: JSON.stringify({ blobs: {}, snapshot }),
        };
      }
    }
    return super.readFromClipboard(data);
  }
}

export const boardMathPaste: ExtensionType = {
  setup: (di) =>
    di.addFactory(
      Clipboard,
      (provider) => new BoardClipboard(provider.get(StdIdentifier)),
      { override: true }
    ),
};
