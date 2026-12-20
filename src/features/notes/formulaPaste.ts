import {
  createSlatePlugin,
  type Descendant,
  ElementApi,
  KEYS,
  type SlateEditor,
  TextApi,
} from 'platejs';
import {
  FORMULA,
  formulaClipboard,
  formulaDocument,
} from '@/features/materials/formulaClipboard';
import { mathTokensToValue } from '@/features/questions/mathTextValue';

const DOLLAR = /(?<!\\)\$/g;

/** Plate reads a display formula or an image inside a pasted paragraph as a
 * block inside that paragraph. A paragraph holds no blocks, so its runs and
 * blocks become siblings, each run keeping the paragraph's props (a list
 * item's indent, an alignment) without the space it had beside the block. */
function unnest(editor: SlateEditor, nodes: Descendant[]): Descendant[] {
  const p = editor.getType(KEYS.p);
  return nodes.flatMap((node): Descendant[] => {
    if (!ElementApi.isElement(node)) return [node];
    const children = unnest(editor, node.children);
    if (
      node.type !== p ||
      !children.some(
        (child) => ElementApi.isElement(child) && editor.api.isBlock(child)
      )
    )
      return [{ ...node, children }];
    const { children: _, ...props } = node;
    const last = children.length - 1;
    return children.map((child, i) => {
      if (!(ElementApi.isElement(child) && child.type === p)) return child;
      const runs = [...child.children];
      const first = runs[0];
      if (i > 0 && TextApi.isText(first))
        runs[0] = { ...first, text: first.text.trimStart() };
      const end = runs.at(-1);
      if (i < last && TextApi.isText(end))
        runs[runs.length - 1] = { ...end, text: end.text.trimEnd() };
      return { ...props, ...child, children: runs };
    });
  });
}

/**
 * Pasted HTML keeps Plate's own reading (images, links, marks, headings,
 * lists, tables), with each rendered formula read in place as an editable
 * equation (Epo 2026-12-20). Plain text reads TeX delimiters. A question
 * field that only accepts inline math takes a display as inline math.
 */
export const formulaPastePlugin = (target: 'note' | 'question' | 'inline') =>
  createSlatePlugin({
    inject: {
      plugins: {
        [KEYS.html]: {
          parser: {
            transformData: ({ data }) =>
              formulaDocument(data)?.documentElement.outerHTML ?? data,
            transformFragment: ({ editor, fragment }) =>
              unnest(editor, fragment),
          },
        },
      },
    },
    key: 'capy-formula-paste',
    parsers: {
      html: {
        deserializer: {
          isElement: true,
          parse: ({ editor, element }) => ({
            texExpression: element.getAttribute('value') ?? '',
            type: editor.getType(
              target !== 'inline' && element.getAttribute(FORMULA) === 'display'
                ? KEYS.equation
                : KEYS.inlineEquation
            ),
          }),
          rules: [{ validAttribute: FORMULA, validNodeName: 'DATA' }],
          withoutChildren: true,
        },
      },
    },
  }).overrideEditor(({ editor, tf: { insertData, insertFragment } }) => ({
    transforms: {
      insertData(data) {
        const block = editor.api.block()?.[0].type;
        const tokens =
          block !== KEYS.codeBlock && block !== KEYS.codeLine
            ? formulaClipboard(data)
            : undefined;
        if (!tokens) return insertData(data);
        // Keep Markdown headings, images and lists in a mixed note paste.
        // A `$` in the text is the text's own (a price), not a formula's.
        if (
          target === 'note' &&
          tokens.length > 1 &&
          editor.plugins[KEYS.markdown]
        ) {
          const markdown = new DataTransfer();
          markdown.setData(
            'text/plain',
            tokens
              .map(({ type, value }) => {
                if (type === 'inline') return '$' + value + '$';
                if (type === 'display') return '\n\n$$\n' + value + '\n$$\n\n';
                return value.replace(DOLLAR, '\\$');
              })
              .join('')
          );
          return insertData(markdown);
        }
        if (target === 'inline') {
          for (const token of tokens)
            if (token.type === 'display') token.type = 'inline';
        }
        editor.tf.insertFragment(mathTokensToValue(tokens));
      },
      // A copied display (a native fragment) goes in as inline math on its
      // own line.
      insertFragment(fragment, options) {
        if (target !== 'inline') return insertFragment(fragment, options);
        const equation = editor.getType(KEYS.equation);
        insertFragment(
          fragment.map(
            (node): Descendant =>
              ElementApi.isElement(node) && node.type === equation
                ? {
                    children: [
                      { text: '' },
                      { ...node, type: editor.getType(KEYS.inlineEquation) },
                      { text: '' },
                    ],
                    type: editor.getType(KEYS.p),
                  }
                : node
          ),
          options
        );
      },
    },
  }));
