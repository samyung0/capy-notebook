import {
  ClipboardAdapter,
  HtmlASTToDeltaExtension,
} from '@blocksuite/affine/shared/adapters';
import { Clipboard, StdIdentifier } from '@blocksuite/affine/std';
import {
  type ExtensionType,
  nanoid,
  type SliceSnapshot,
} from '@blocksuite/affine/store';
import {
  FORMULA,
  formulaClipboard,
  formulaDocument,
} from '@/features/materials/formulaClipboard';
import type { MathTextToken } from '@/features/questions/parseMathText';

const MARKER = `data[${FORMULA}]`;
const BLOCK = 'p,div,li,blockquote,h1,h2,h3,h4,h5,h6,tr,pre';
const LINE = 'p,div,li,blockquote,h1,h2,h3,h4,h5,h6,td,th,body';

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
      delta.push({ attributes: { latex: value }, insert: ' ' });
      if (type === 'display') flush();
    }
  }
  flush();
  return content;
}

/** The text and formulas of marked HTML, a line per block, table cells
 * apart: what the canvas makes a note of, as it does of a paste's text. */
function textTokens(body: HTMLElement) {
  const tokens: MathTextToken[] = [];
  let newline = false;
  const append = (token: MathTextToken) => {
    if (newline && tokens.length) tokens.push({ type: 'text', value: '\n' });
    newline = false;
    tokens.push(token);
  };
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent?.replaceAll('\u00a0', ' ') ?? '';
      if (value && !(newline && !value.trim())) append({ type: 'text', value });
    } else if (node instanceof Element) {
      if (node.matches(MARKER))
        return append({
          type: node.getAttribute(FORMULA) === 'display' ? 'display' : 'inline',
          value: node.getAttribute('value') ?? '',
        });
      if (node.matches('script,style,meta,link,br.Apple-interchange-newline'))
        return;
      if (node.matches('br')) return append({ type: 'text', value: '\n' });
      if (node.matches('td,th') && node.previousElementSibling)
        append({ type: 'text', value: ' ' });
      const block = node.matches(BLOCK);
      if (block) newline = true;
      node.childNodes.forEach(visit);
      if (block) newline = true;
    }
  };
  body.childNodes.forEach(visit);
  return tokens;
}

/** Text in a display's own line (its nearest block) before or after it. */
function textBeside(marker: Element, side: 'previousSibling' | 'nextSibling') {
  const line = marker.parentElement?.closest(LINE);
  for (let node: Node | null = marker; node && node !== line; ) {
    for (let next = node[side]; next; next = next[side])
      if (next.textContent?.trim()) return true;
    node = node.parentNode;
  }
  return false;
}

/** Pasted HTML for BlockSuite's own HTML paste into a note, which keeps its
 * images, links, marks and lists: each formula as its marker (formulaDelta
 * reads it), a display on its own line, since BlockSuite splits a paragraph
 * at its line breaks. Undefined when the HTML holds no formula. */
export function boardFormulaHtml(html: string) {
  if (html.includes('data-blocksuite-snapshot')) return;
  const page = formulaDocument(html);
  if (!page) return;
  for (const br of page.body.querySelectorAll('br.Apple-interchange-newline'))
    br.remove();
  for (const marker of page.body.querySelectorAll(
    `data[${FORMULA}="display"]`
  )) {
    const { nextSibling: after, previousSibling: before } = marker;
    if (textBeside(marker, 'previousSibling')) {
      if (before?.nodeType === Node.TEXT_NODE)
        before.textContent = before.textContent?.trimEnd() ?? '';
      marker.before(page.createElement('br'));
    }
    if (textBeside(marker, 'nextSibling')) {
      if (after?.nodeType === Node.TEXT_NODE)
        after.textContent = after.textContent?.trimStart() ?? '';
      marker.after(page.createElement('br'));
    }
  }
  return page.documentElement.outerHTML;
}

/** A marked formula as the inline LaTeX run a board note holds. A store
 * extension: the clipboard's adapters read the store's matchers. */
export const formulaDelta = HtmlASTToDeltaExtension({
  match: (ast) =>
    ast.type === 'element' &&
    ast.tagName === 'data' &&
    ast.properties.dataFormula !== undefined,
  name: 'capy-formula',
  toDelta: (ast) =>
    ast.type === 'element'
      ? [{ attributes: { latex: String(ast.properties.value) }, insert: ' ' }]
      : [],
});

/** The canvas itself pastes a text note from the clipboard (BlockSuite reads
 * only its text there), so it takes the text and formulas; a caret in a note
 * pastes the HTML through BlockSuite's paste pipeline, its selection and undo
 * handling included, with the formulas marked. */
export class BoardClipboard extends Clipboard {
  constructor(...args: ConstructorParameters<typeof Clipboard>) {
    super(...args);
    // BlockSuite's paste is an instance field, so it is wrapped here.
    const pasteSlice = this.paste;
    this.paste = (event, ...at) => {
      const data = event.clipboardData;
      const html = data && boardFormulaHtml(data.getData('text/html'));
      if (!html) return pasteSlice(event, ...at);
      const marked = new DataTransfer();
      for (const type of data.types)
        if (type !== 'Files')
          marked.setData(
            type,
            type === 'text/html' ? html : data.getData(type)
          );
      return pasteSlice(
        new ClipboardEvent('paste', { clipboardData: marked }),
        ...at
      );
    };
  }

  override readFromClipboard(data: DataTransfer) {
    const html = data.getData('text/html');
    if (!html.includes('data-blocksuite-snapshot')) {
      const body = formulaDocument(html)?.body;
      const tokens = body ? textTokens(body) : formulaClipboard(data);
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
