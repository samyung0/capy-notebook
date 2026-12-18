import type { MathfieldElement } from 'mathlive';
import type { MathTextToken } from '@/features/questions/parseMathText';
import { inertTex } from './inertTex';

// Lamar's MathJax arrays use *{20}{r}. KaTeX and MathLive both require
// explicit columns. Only expand simple, bounded repetition in array preambles.
const REPEATED_COLUMN = /(\\begin\{array\}\s*\{)\*\{([1-9]\d?)\}\{([lcr])\}\}/g;
function portableTex(tex: string) {
  return tex.replace(
    REPEATED_COLUMN,
    (_, prefix: string, count: string, align: string) =>
      prefix + align.repeat(Number(count)) + '}'
  );
}

const DIGIT = /\d/;
const SPACE = /\s/;
const MATH_HTML =
  /data-(?:tex|latex)|katex|mathjax|mjx-container|<math\b|math\/tex/i;
const DISPLAY = /mode\s*=\s*display/i;
const BLOCK = 'p,div,li,blockquote,h1,h2,h3,h4,h5,h6,tr,pre';
const TEX_OWNER =
  '[data-tex],[data-latex],.katex-display,.katex,mjx-container,.MathJax,math,script[type^="math/tex"]';
const TEX_SOURCE =
  'annotation[encoding="application/x-tex" i],annotation[encoding="application/x-latex" i]';

/** A selection can contain the visual glyphs, accessible MathML and source
 * for the same formula. Read the outer renderer once, never its layout spans. */
function rendered(element: Element): MathTextToken | undefined {
  const script = element.matches('script[type^="math/tex"]');
  const math = element.matches('math')
    ? element
    : element.querySelector('math');
  const source = script
    ? element.textContent
    : (element.getAttribute('data-tex') ??
      element.getAttribute('data-latex') ??
      element
        .querySelector('mjx-math[data-latex]')
        ?.getAttribute('data-latex') ??
      element.querySelector(TEX_SOURCE)?.textContent ??
      math?.getAttribute('alttext'));
  const value = source?.trim();
  if (!value) return;
  const display =
    element.matches(
      '.katex-display, [display="true"], [display="block"], [data-display]:not([data-display="false"])'
    ) ||
    math?.getAttribute('display') === 'block' ||
    (script && DISPLAY.test(element.getAttribute('type') ?? ''));
  return { type: display ? 'display' : 'inline', value };
}

const DELIMITERS = new Map([
  ['$', '$'],
  ['$$', '$$'],
  ['\\(', '\\)'],
  ['\\[', '\\]'],
]);

/** Read explicit pairs only. A price, an escaped dollar or an unfinished
 * command should still paste as ordinary text. */
function delimited(text: string): MathTextToken[] {
  const tokens: MathTextToken[] = [];
  let start = 0;
  let open = '';
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' && open === '$') open = '';
    if (ch !== '\\' && ch !== '$') continue;
    const marker =
      ch === '$' && text[i + 1] !== '$' ? '$' : text.slice(i, i + 2);
    if (open && marker === DELIMITERS.get(open)) {
      const end = i + marker.length;
      if (
        marker !== '$' ||
        !(SPACE.test(text[i - 1]) || DIGIT.test(text[end] ?? ''))
      ) {
        const value = text.slice(from + open.length, i).trim();
        if (value) {
          if (start < from)
            tokens.push({ type: 'text', value: text.slice(start, from) });
          tokens.push({
            type: open === '$$' || open === '\\[' ? 'display' : 'inline',
            value,
          });
          start = end;
        }
        open = '';
        i = end - 1;
        continue;
      }
      open = '';
    }
    if (
      (!open || open === '$') &&
      DELIMITERS.has(marker) &&
      !(marker === '$' && SPACE.test(text[i + 1] ?? ''))
    ) {
      open = marker;
      from = i;
    }
    i += marker.length - 1;
  }
  if (start < text.length)
    tokens.push({ type: 'text', value: text.slice(start) });
  return tokens;
}

function htmlMath(html: string) {
  const root = document.createElement('template');
  root.innerHTML = html;
  const content = root.content;
  const formulas = new Map<Element, MathTextToken>();
  // MathJax 2 leaves the source script *beside* its rendered output.
  for (const script of content.querySelectorAll('script[type^="math/tex"]')) {
    const view = script.previousElementSibling;
    if (
      view?.matches(
        '.MathJax,.MathJax_Display,.MathJax_SVG,.MathJax_SVG_Display'
      )
    )
      view.remove();
    const preview = script.previousElementSibling;
    if (preview?.matches('.MathJax_Preview')) preview.remove();
  }
  for (const element of content.querySelectorAll(TEX_OWNER)) {
    if (
      !content.contains(element) ||
      element.closest('pre,code:not([data-tex])')
    )
      continue;
    const formula = rendered(element);
    if (!formula) continue;
    const marker = document.createElement('span');
    formulas.set(marker, formula);
    element.replaceWith(marker);
  }
  if (!formulas.size) return;
  const tokens: MathTextToken[] = [];
  let newline = false;
  function append(token: MathTextToken) {
    if (newline && tokens.length) tokens.push({ type: 'text', value: '\n' });
    newline = false;
    tokens.push(token);
  }
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent?.replaceAll('\u00a0', ' ') ?? '';
      if (value && !(newline && !value.trim())) append({ type: 'text', value });
    } else if (node instanceof Element) {
      const formula = formulas.get(node);
      if (formula) return append(formula);
      if (node.matches('script,style,meta,link,br.Apple-interchange-newline'))
        return;
      if (node.matches('br')) return append({ type: 'text', value: '\n' });
      const block = node.matches(BLOCK);
      if (block) newline = true;
      node.childNodes.forEach(visit);
      if (block) newline = true;
    }
  };
  content.childNodes.forEach(visit);
  return tokens;
}

function read(data: DataTransfer): MathTextToken[] | undefined {
  const html = data.getData('text/html');
  if (html && MATH_HTML.test(html)) {
    const tokens = htmlMath(html);
    if (tokens) return tokens;
  }
  const text = data.getData('text/plain');
  const latex = data.getData('application/x-latex').trim();
  if (latex) {
    const wrapped = delimited(text.trim());
    return [
      {
        type:
          wrapped.length === 1 && wrapped[0].type === 'display'
            ? 'display'
            : 'inline',
        value: latex,
      },
    ];
  }
  if (
    !(text.includes('$') || text.includes('\\(') || text.includes('\\[')) ||
    text.includes('`')
  )
    return;
  const tokens = delimited(text);
  if (tokens.some((t) => t.type !== 'text')) return tokens;
}

export function formulaClipboard(data: DataTransfer) {
  const tokens = read(data);
  if (!tokens) return;
  for (const token of tokens)
    if (token.type !== 'text') token.value = portableTex(token.value);
  return tokens;
}

/** An already-open MathLive field takes only a single expression. Leave its
 * own MathLive-to-MathLive clipboard formats and normal typing to the field. */
export function pasteIntoMathField(this: MathfieldElement, event: Event) {
  if (!(event instanceof ClipboardEvent)) return;
  const data = event.clipboardData;
  if (this.readOnly || !data || data.getData('application/x-latex')) return;
  const tokens = formulaClipboard(data)?.filter((token) => token.value.trim());
  if (tokens?.length !== 1 || tokens[0].type === 'text') return;
  event.preventDefault();
  event.stopImmediatePropagation();
  this.insert(inertTex(tokens[0].value), {
    format: 'latex',
    selectionMode: 'after',
  });
}
