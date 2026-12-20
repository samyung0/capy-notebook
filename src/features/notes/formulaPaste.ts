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

/** The node with the text at its start or end trimmed. */
function trimmed(node: Descendant, start: boolean): Descendant {
  if (TextApi.isText(node))
    return {
      ...node,
      text: start ? node.text.trimStart() : node.text.trimEnd(),
    };
  const children = [...node.children];
  const at = start ? 0 : children.length - 1;
  children[at] = trimmed(children[at], start);
  return { ...node, children };
}

/** Plate reads a display formula inside a pasted paragraph as a block inside
 * that paragraph. A paragraph holds no formula block, so the paragraph is cut
 * around it, each part keeping the paragraph's props (a list item's indent,
 * an alignment) without the space it had beside the formula. Every other
 * block in a paragraph (a picture) stays as Plate reads it (Epo 2026-12-20,
 * "Formulas only"). */
function liftDisplays(editor: SlateEditor, nodes: Descendant[]): Descendant[] {
  const p = editor.getType(KEYS.p);
  const equation = editor.getType(KEYS.equation);
  const isDisplay = (node: Descendant) =>
    ElementApi.isElement(node) && node.type === equation;
  return nodes.flatMap((node): Descendant[] => {
    if (!ElementApi.isElement(node)) return [node];
    const children = liftDisplays(editor, node.children);
    if (node.type !== p || !children.some(isDisplay))
      return [{ ...node, children }];
    const { children: _, ...props } = node;
    const parts: Descendant[] = [];
    let run: Descendant[] = [];
    const flush = () => {
      if (!run.length) return;
      const [only] = run;
      parts.push(
        run.length === 1 && ElementApi.isElement(only) && only.type === p
          ? { ...props, ...only }
          : { ...props, children: run }
      );
      run = [];
    };
    for (const child of children)
      if (isDisplay(child)) {
        flush();
        parts.push(child);
      } else run.push(child);
    flush();
    return parts.map((part, i) => {
      if (isDisplay(part)) return part;
      let kept = part;
      if (i > 0 && isDisplay(parts[i - 1])) kept = trimmed(kept, true);
      if (i < parts.length - 1 && isDisplay(parts[i + 1]))
        kept = trimmed(kept, false);
      return kept;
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
            // A paste with no display formula keeps Plate's fragment.
            transformFragment: ({ data, editor, fragment }) =>
              data.includes(`${FORMULA}="display"`)
                ? liftDisplays(editor, fragment)
                : fragment,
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
