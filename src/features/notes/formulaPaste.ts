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
import { blockIndent } from './equationPlugins';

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
 * around it, each part keeping the paragraph's props (an alignment). Every
 * other block in a paragraph (a picture) stays as Plate reads it (Epo
 * 2026-12-20, "Formulas only"). A cut list item keeps its marker on its first
 * text only; the formula and the text after it keep the item's indent, as
 * Plate's indent list numbers an item from the last one at its indent and
 * steps over indented blocks between, so the list and its numbering continue
 * (Epo 2026-12-20, "Fix after landing"). An item that opens with a formula
 * keeps its marker on an empty line before it, and whitespace alone between
 * two formulas, or after one in a cut paragraph, leaves no paragraph (Epo
 * 2026-12-20, paste follow-up review). */
function liftDisplays(editor: SlateEditor, nodes: Descendant[]): Descendant[] {
  const p = editor.getType(KEYS.p);
  const equation = editor.getType(KEYS.equation);
  const isDisplay = (node: Descendant | undefined) =>
    ElementApi.isElement(node) && node.type === equation;
  const blank = (node: Descendant): boolean =>
    TextApi.isText(node)
      ? !node.text.trim()
      : node.type === p && node.children.every(blank);
  const lifted = nodes.flatMap((node): Descendant[] => {
    if (!ElementApi.isElement(node)) return [node];
    const children = liftDisplays(editor, node.children);
    if (node.type !== p || !children.some(isDisplay))
      return [{ ...node, children }];
    const { children: _, ...props } = node;
    const {
      checked: _checked,
      listRestart: _restart,
      listRestartPolite: _restartPolite,
      listStart: _start,
      listStyleType: _style,
      ...continued
    } = props;
    let own = props;
    const parts: Descendant[] = [];
    let run: Descendant[] = [];
    const flush = () => {
      // Whitespace alone after a cut formula leaves no paragraph.
      if (parts.length && run.every(blank)) run = [];
      if (!run.length) return;
      const [only] = run;
      parts.push(
        run.length === 1 && ElementApi.isElement(only) && only.type === p
          ? { ...own, ...only }
          : { ...own, children: run }
      );
      own = continued;
      run = [];
    };
    for (const child of children)
      if (isDisplay(child)) {
        // An item that opens with a formula keeps its marker on an empty
        // line before it, so its number and the count hold.
        if (!(parts.length || run.length) && props.listStyleType)
          run.push({ text: '' });
        flush();
        parts.push(
          props.indent == null ? child : { ...child, indent: props.indent }
        );
      } else run.push(child);
    flush();
    return parts;
  });
  if (!lifted.some(isDisplay)) return lifted;
  // A paragraph of whitespace with no list marker (an item's marker line
  // stays).
  const loose = (node: Descendant | undefined) =>
    ElementApi.isElement(node) &&
    node.type === p &&
    !node.listStyleType &&
    blank(node);
  // Whether the first block before (after) each, past loose ones, is a
  // formula: one pass each way, as a paste may hold thousands of blank lines.
  const before: boolean[] = [];
  const after: boolean[] = [];
  for (let i = 0, seen = false; i < lifted.length; i++) {
    before[i] = seen;
    seen = isDisplay(lifted[i]) || (seen && loose(lifted[i]));
  }
  for (let i = lifted.length - 1, seen = false; i >= 0; i--) {
    after[i] = seen;
    seen = isDisplay(lifted[i]) || (seen && loose(lifted[i]));
  }
  // No text beside a formula starts or ends with a space, and whitespace
  // alone between two leaves no paragraph, also where Plate wrapped the text
  // in a paragraph itself (a paste of a paragraph's inside, a cell's or a
  // heading's).
  return lifted.flatMap((node, i) => {
    if (!ElementApi.isElement(node) || node.type !== p) return [node];
    if (before[i] && after[i] && loose(node)) return [];
    let kept: Descendant = node;
    if (isDisplay(lifted[i - 1])) kept = trimmed(kept, true);
    if (isDisplay(lifted[i + 1])) kept = trimmed(kept, false);
    return kept;
  });
}

/** Displays at a paste's root take the indent of the block at the caret, so
 * a list goes on past them (Epo 2026-12-20). */
function indentDisplays(editor: SlateEditor, nodes: Descendant[]) {
  const { indent } = blockIndent(editor);
  const equation = editor.getType(KEYS.equation);
  return indent === undefined
    ? nodes
    : nodes.map((node) =>
        ElementApi.isElement(node) &&
        node.type === equation &&
        node.indent === undefined
          ? { ...node, indent }
          : node
      );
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
                ? indentDisplays(editor, liftDisplays(editor, fragment))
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
        if (!tokens) {
          // Plate's own HTML paste inserts without this insertFragment.
          insertData(data);
          return caretAfterFormula(editor);
        }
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
        if (target !== 'inline') {
          insertFragment(indentDisplays(editor, fragment), options);
          return caretAfterFormula(editor);
        }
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
        caretAfterFormula(editor);
      },
    },
  }));

/** A paste that ends with an inline formula leaves the caret after it, as
 * typing goes on in the text, not into the formula. */
function caretAfterFormula(editor: SlateEditor) {
  const formula = editor.api.above({
    match: { type: editor.getType(KEYS.inlineEquation) },
  });
  const after = formula && editor.api.after(formula[1]);
  if (after) editor.tf.select(after);
}
