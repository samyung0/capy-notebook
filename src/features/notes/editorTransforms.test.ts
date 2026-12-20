import { codeBlockToDecorations } from '@platejs/code-block';
import { CodeBlockPlugin } from '@platejs/code-block/react';
import { common, createLowlight } from 'lowlight';
import { createSlatePlugin, KEYS } from 'platejs';
import { createPlateEditor } from 'platejs/react';
import { describe, expect, it } from 'vitest';
import {
  clearEditorFormatting,
  toggleEditorBlock,
  toggleNoteList,
} from './editorTransforms';
import { MaterialKit } from './plugins';
import { VoidBlockBreakPlugin } from './voidBlockBreak';

function createCodeEditor(text = 'console.log()') {
  const lowlight = createLowlight(common);
  const editor = createPlateEditor({
    plugins: [CodeBlockPlugin.configure({ options: { lowlight } })],
    value: [{ children: [{ text }], type: KEYS.p }],
  });
  editor.tf.select({ offset: text.length, path: [0, 0] });
  toggleEditorBlock(editor, KEYS.codeBlock);
  return editor;
}

describe('toggleEditorBlock', () => {
  it('creates the nested code-line shape required by Enter', () => {
    const editor = createCodeEditor();

    editor.tf.insertBreak();

    expect(editor.children).toHaveLength(1);
    expect(editor.children[0]).toMatchObject({
      children: [
        { children: [{ text: 'console.log()' }], type: KEYS.codeLine },
        { children: [{ text: '' }], type: KEYS.codeLine },
      ],
      type: KEYS.codeBlock,
    });
  });

  it('keeps multiline plain-text paste inside the current code block', () => {
    const editor = createCodeEditor('');
    const data = {
      getData: (type: string) => (type === 'text/plain' ? 'first\nsecond' : ''),
    } as DataTransfer;

    editor.tf.insertData(data);

    expect(editor.children).toHaveLength(1);
    expect(editor.children[0]).toMatchObject({
      children: [
        { children: [{ text: 'first' }], type: KEYS.codeLine },
        { children: [{ text: 'second' }], type: KEYS.codeLine },
      ],
      type: KEYS.codeBlock,
    });
  });

  it('produces JavaScript decorations for console.log', () => {
    const editor = createCodeEditor();
    editor.tf.setNodes({ lang: 'javascript' }, { at: [0] });
    const codeBlock = editor.children[0];
    const decorations = codeBlockToDecorations(editor, [codeBlock, [0]]);
    const classNames = [...decorations.values()]
      .flat()
      .map((item) => (item as { className?: string }).className);

    expect(classNames).toContain('hljs-variable language_');
    expect(classNames).toContain('hljs-title function_');
  });
});

describe('clearEditorFormatting', () => {
  it('strips every mark from an expanded selection', () => {
    // Regression: editor.tf.removeMarks() without keys only clears pending
    // caret marks, so the toolbar's "Clear formatting" did nothing.
    const editor = createPlateEditor({
      value: [
        {
          children: [
            { bold: true, text: 'bold' },
            { italic: true, text: ' and ', underline: true },
            { color: '#ff0000', highlight: true, text: 'colored' },
          ],
          type: KEYS.p,
        },
      ],
    });
    editor.tf.select({
      anchor: { offset: 0, path: [0, 0] },
      focus: { offset: 'colored'.length, path: [0, 2] },
    });

    clearEditorFormatting(editor);

    const leaves = (
      editor.children[0] as { children: Record<string, unknown>[] }
    ).children;
    for (const leaf of leaves) {
      expect(Object.keys(leaf)).toEqual(['text']);
    }
    expect(leaves.map((leaf) => leaf.text).join('')).toBe('bold and colored');
  });

  it('keeps marks outside the selection', () => {
    const editor = createPlateEditor({
      value: [
        {
          children: [
            { bold: true, text: 'keep' },
            { bold: true, text: ' drop' },
          ],
          type: KEYS.p,
        },
      ],
    });
    editor.tf.select({
      anchor: { offset: 'keep'.length, path: [0, 0] },
      focus: { offset: ' drop'.length, path: [0, 1] },
    });

    clearEditorFormatting(editor);

    const leaves = (
      editor.children[0] as { children: Record<string, unknown>[] }
    ).children;
    expect(leaves[0]).toEqual({ bold: true, text: 'keep' });
    expect(leaves[1]).toEqual({ text: ' drop' });
  });
});

describe('VoidBlockBreakPlugin', () => {
  it('opens a paragraph below a selected embed instead of copying it', () => {
    const video = {
      children: [{ text: '' }],
      type: 'video',
      videoId: 'URUJD5NEXC8',
    };
    const editor = createPlateEditor({
      plugins: [
        createSlatePlugin({
          key: 'video',
          node: { isElement: true, isVoid: true, type: 'video' },
        }),
        VoidBlockBreakPlugin,
      ],
      value: [video],
    });
    editor.tf.select({ offset: 0, path: [0, 0] });

    editor.tf.insertBreak();

    expect(editor.children).toEqual([
      video,
      { children: [{ text: '' }], type: KEYS.p },
    ]);
    expect(editor.selection?.anchor.path).toEqual([1, 0]);
  });
});

describe('the note kit', () => {
  it('keeps a display formula’s indent and drops its list props', () => {
    const editor = createPlateEditor({
      plugins: MaterialKit,
      value: [
        {
          checked: false,
          children: [{ text: '' }],
          indent: 1,
          listStart: 2,
          listStyleType: 'todo',
          texExpression: 'x',
          type: KEYS.equation,
        },
      ],
    });
    editor.tf.normalize({ force: true });
    expect(editor.children[0]).toEqual({
      children: [{ text: '' }],
      indent: 1,
      texExpression: 'x',
      type: KEYS.equation,
    });
  });
});

describe('toggleNoteList', () => {
  it('leaves a selected display formula as it is', () => {
    const formula = {
      children: [{ text: '' }],
      indent: 1,
      texExpression: 'x',
      type: KEYS.equation,
    };
    const editor = createPlateEditor({
      plugins: MaterialKit,
      value: [{ children: [{ text: 'a' }], type: KEYS.p }, formula],
    });
    editor.tf.select([1]);

    toggleNoteList(editor, { listStyleType: 'decimal' });

    expect(editor.children[1]).toEqual(formula);
  });
});
