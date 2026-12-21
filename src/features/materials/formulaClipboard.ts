import type { MathfieldElement } from 'mathlive';
import { QUESTION_GRAPH_LATEX_MAX } from '@/api/limits.generated';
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

/** A pasted formula holds at most what a typed one on a canvas or in a graph
 * may (the catalogs' `LATEX_MAX`); a longer one stays its TeX as text
 * (Epo 2026-12-20). */
const fits = (tex: string) => tex.length <= QUESTION_GRAPH_LATEX_MAX;

const DIGIT = /\d/;
const SPACE = /\s/;
const MATH_HTML =
  /data-(?:tex|latex)|katex|mathjax|mjx-container|<math\b|math\/tex/i;
const DISPLAY = /mode\s*=\s*display/i;
const TEX_OWNER =
  '[data-tex],[data-latex],.katex-display,.katex,mjx-container,.MathJax,math,script[type^="math/tex"]';
const TEX_SOURCE =
  'annotation[encoding="application/x-tex" i],annotation[encoding="application/x-latex" i]';
// MathJax 2 output (HTML-CSS, SVG, CommonHTML) beside its source script.
const MATHJAX2_VIEW =
  '.MathJax,.MathJax_Display,.MathJax_SVG,.MathJax_SVG_Display,.MathJax_CHTML,.MJXc-display';

// MediaWiki keeps a formula's MathML beside a picture of the same formula,
// both of which Firefox copies: once the TeX is read, the picture goes too
// (Epo 2026-12-20).
const RENDERED_WITH_PICTURE = '.mwe-math-element';

/** The attribute of the `<data value="TeX">` element a pasted formula
 * becomes, holding `inline` or `display`; the note, question and Canvas HTML
 * readers take the TeX from `value`, never from its text. */
export const FORMULA = 'data-formula';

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

/** Pasted HTML parsed with each rendered formula (MathJax 2 to 4, KaTeX,
 * MathML with TeX, Capy's `data-tex`) replaced by its FORMULA element, or by
 * its delimited TeX as text when too long; undefined when it holds none.
 * Everything else stays for the editor's own HTML reader. */
export function formulaDocument(html: string): Document | undefined {
  if (!MATH_HTML.test(html)) return;
  const page = new DOMParser().parseFromString(html, 'text/html');
  const body = page.body;
  for (const script of body.querySelectorAll('script[type^="math/tex"]')) {
    const view = script.previousElementSibling;
    if (view?.matches(MATHJAX2_VIEW)) view.remove();
    const preview = script.previousElementSibling;
    if (preview?.matches('.MathJax_Preview')) preview.remove();
  }
  let found = false;
  for (const element of body.querySelectorAll(TEX_OWNER)) {
    if (!body.contains(element) || element.closest('pre,code:not([data-tex])'))
      continue;
    const formula = rendered(element);
    if (!formula) continue;
    found = true;
    const owner = element.closest(RENDERED_WITH_PICTURE) ?? element;
    const tex = portableTex(formula.value);
    if (fits(tex)) {
      const marker = page.createElement('data');
      marker.setAttribute(FORMULA, formula.type);
      marker.setAttribute('value', tex);
      // Text, so the HTML readers keep the spaces on both of its sides.
      marker.textContent = formula.value;
      owner.replaceWith(marker);
    } else {
      const fence = formula.type === 'display' ? '$$' : '$';
      owner.replaceWith(fence + formula.value + fence);
    }
  }
  return found ? page : undefined;
}

const DELIMITERS = new Map([
  ['$', '$'],
  ['$$', '$$'],
  ['\\(', '\\)'],
  ['\\[', '\\]'],
]);

/** Read explicit pairs only. A price, an escaped dollar or an unfinished
 * command should still paste as ordinary text, and so does a formula past
 * the length cap, delimiters and all. Undefined without a pair. */
function delimited(text: string): MathTextToken[] | undefined {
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
        const value = portableTex(text.slice(from + open.length, i).trim());
        if (value) {
          if (start < from)
            tokens.push({ type: 'text', value: text.slice(start, from) });
          tokens.push(
            fits(value)
              ? {
                  type: open === '$$' || open === '\\[' ? 'display' : 'inline',
                  value,
                }
              : { type: 'text', value: text.slice(from, end) }
          );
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
  if (!tokens.length) return;
  if (start < text.length)
    tokens.push({ type: 'text', value: text.slice(start) });
  return tokens;
}

/** The formulas in a clipboard's text: TeX delimiters, or a MathLive copy's
 * own format. */
function textFormulas(data: DataTransfer): MathTextToken[] | undefined {
  const text = data.getData('text/plain');
  const latex = portableTex(data.getData('application/x-latex').trim());
  if (latex) {
    if (!fits(latex)) return [{ type: 'text', value: text }];
    const wrapped = delimited(text.trim());
    return [
      {
        type:
          wrapped?.length === 1 && wrapped[0].type === 'display'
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
  return delimited(text);
}

/** A plain-text paste's formulas. Pasted HTML goes to the editor's own HTML
 * reader, which takes its formulas from formulaDocument, so the rest of the
 * paste (images, links, marks, lists, tables) is kept. */
export function formulaClipboard(
  data: DataTransfer
): MathTextToken[] | undefined {
  if (!data.getData('text/html')) return textFormulas(data);
}

/** An already-open MathLive field takes only a single expression. Leave its
 * own MathLive-to-MathLive clipboard formats and normal typing to the field. */
export function pasteIntoMathField(this: MathfieldElement, event: Event) {
  if (!(event instanceof ClipboardEvent)) return;
  const data = event.clipboardData;
  if (this.readOnly || !data || data.getData('application/x-latex')) return;
  let tex: string | null | undefined;
  const body = formulaDocument(data.getData('text/html'))?.body;
  if (body) {
    const markers = body.querySelectorAll(`data[${FORMULA}]`);
    tex = markers[0]?.getAttribute('value');
    for (const marker of markers) marker.remove();
    if (markers.length !== 1 || body.textContent?.trim()) return;
  } else {
    const tokens = textFormulas(data)?.filter((token) => token.value.trim());
    if (tokens?.length === 1 && tokens[0].type !== 'text')
      tex = tokens[0].value;
  }
  if (!tex) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  this.insert(inertTex(tex), { format: 'latex', selectionMode: 'after' });
}
