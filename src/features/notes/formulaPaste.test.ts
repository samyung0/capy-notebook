import { parseHTML } from 'linkedom';
import { createPlateEditor } from 'platejs/react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { QUESTION_GRAPH_LATEX_MAX } from '@/api/limits.generated';
import { formulaClipboard } from '@/features/materials/formulaClipboard';
import { valueToMathText } from '@/features/questions/mathTextValue';
import { EquationPlugin, InlineEquationPlugin } from './equationPlugins';
import { formulaPastePlugin } from './formulaPaste';
import { pastedImage, pastedImagesPlugin } from './pastedImages';
import { MaterialKit } from './plugins';

const BODY = /<body[\s>]/i;
const HTML = /<html[\s>]/i;

beforeAll(() => {
  const { window } = parseHTML('<html><body></body></html>');
  for (const key of ['document', 'Node', 'Element'] as const)
    vi.stubGlobal(key, window[key]);
  // Browsers imply <html> and <body> around a clipboard fragment; linkedom
  // needs them written.
  vi.stubGlobal(
    'DOMParser',
    class {
      parseFromString(html: string, type: DOMParserSupportedType) {
        const page = BODY.test(html) ? html : `<body>${html}</body>`;
        return new window.DOMParser().parseFromString(
          HTML.test(page) ? page : `<html>${page}</html>`,
          type
        );
      }
    }
  );
  vi.stubGlobal(
    'DataTransfer',
    class {
      files = [];
      values = new Map<string, string>();
      get types() {
        return [...this.values.keys()];
      }
      getData(type: string) {
        return this.values.get(type) ?? '';
      }
      setData(type: string, value: string) {
        this.values.set(type, value);
      }
    }
  );
});
afterAll(() => vi.unstubAllGlobals());

function clipboard(text: string, html = '', latex = '') {
  const values: Record<string, string> = {
    'application/x-latex': latex,
    'text/html': html,
    'text/plain': text,
  };
  return {
    files: [],
    getData: (key: string) => values[key] ?? '',
    types: Object.keys(values).filter((k) => values[k]),
  } as unknown as DataTransfer;
}

function paste(
  data: DataTransfer,
  target: Parameters<typeof formulaPastePlugin>[0]
) {
  const editor = createPlateEditor({
    plugins: [InlineEquationPlugin, EquationPlugin, formulaPastePlugin(target)],
    value: [{ children: [{ text: '' }], type: 'p' }],
  });
  editor.tf.select({ offset: 0, path: [0, 0] });
  editor.tf.insertData(data);
  return editor;
}

/** The note editor's own plugins, its pasted-image path included. */
function pasteInNote(data: DataTransfer) {
  const editor = createPlateEditor({
    plugins: [...MaterialKit, pastedImagesPlugin(true)],
    value: [{ children: [{ text: '' }], type: 'p' }],
  });
  editor.tf.select({ offset: 0, path: [0, 0] });
  editor.tf.insertData(data);
  return editor.children as unknown as {
    children?: { text?: string }[];
    id?: string;
    type?: string;
  }[];
}

const matrix = String.raw`<mjx-container class="MathJax" display="true"><mjx-math data-latex="\begin{array}{*{20}{r}}1&amp;2\\3&amp;4\end{array}"><mjx-mn data-latex="1">1</mjx-mn></mjx-math></mjx-container><br class="Apple-interchange-newline">`;
const source = String.raw`\begin{array}{rrrrrrrrrrrrrrrrrrrr}1&2\\3&4\end{array}`;

it('takes the complete MathJax matrix once, with explicit columns and no styled glyphs', () => {
  const data = clipboard('1 2 3 4', matrix);
  expect(paste(data, 'note').children).toMatchObject([
    { texExpression: source, type: 'equation' },
  ]);
  expect(valueToMathText(paste(data, 'question').children)).toBe(
    '$$' + source + '$$'
  );
  expect(valueToMathText(paste(data, 'inline').children)).toBe(
    '$' + source + '$'
  );
});

it('keeps the rest of a pasted page, reading its formulas in place', () => {
  const children = pasteInNote(
    clipboard(
      'wrong',
      '<html><body><!--StartFragment--><p>Let <mjx-container class="MathJax"><mjx-math data-latex="a_i">ai</mjx-math></mjx-container> be in <a href="https://example.com/notes">the notes</a>, so <mjx-container class="MathJax" display="true"><mjx-math data-latex="\\sum a_i">∑ai</mjx-math></mjx-container> holds.</p><img src="https://cdn.example/fig.png" alt="Figure"><ul><li>one</li></ul><!--EndFragment--></body></html>'
    )
  );
  expect(children).toMatchObject([
    {
      children: [
        { text: 'Let ' },
        { texExpression: 'a_i', type: 'inline_equation' },
        { text: ' be in ' },
        {
          children: [{ text: 'the notes' }],
          type: 'a',
          url: 'https://example.com/notes',
        },
        { text: ', so' },
      ],
      type: 'p',
    },
    { texExpression: '\\sum a_i', type: 'equation' },
    { children: [{ text: 'holds.' }], type: 'p' },
    { type: 'placeholder' },
    { children: [{ text: 'one' }], indent: 1, listStyleType: 'disc' },
  ]);
  // The image takes the pasted-image upload path.
  expect(pastedImage(children[3].id!)).toMatchObject({
    url: 'https://cdn.example/fig.png',
  });
});

it('reads KaTeX and MathJax 2, inline and display', () => {
  const katex =
    '<p>Let <span class="katex"><math><semantics><mi>b</mi><annotation encoding="application/x-tex">b^2</annotation></semantics></math><span class="katex-html">b2</span></span> and</p><span class="katex-display"><span class="katex"><math display="block"><semantics><mi>c</mi><annotation encoding="application/x-tex">c_1</annotation></semantics></math></span></span>';
  expect(
    valueToMathText(paste(clipboard('', katex), 'question').children)
  ).toBe('Let $b^2$ and\n\n$$c_1$$');
  const mathJax2 =
    '<p>Take <span class="MathJax_Preview"></span><span class="MathJax" id="MathJax-Element-1-Frame">x2</span><script type="math/tex" id="MathJax-Element-1">x^2</script> then</p><div class="MathJax_Display"><span class="MathJax" id="MathJax-Element-2-Frame">∑</span></div><script type="math/tex; mode=display" id="MathJax-Element-2">\\sum x</script>';
  expect(
    valueToMathText(paste(clipboard('', mathJax2), 'question').children)
  ).toBe('Take $x^2$ then\n\n$$\\sum x$$');
  expect(
    valueToMathText(paste(clipboard('', mathJax2), 'inline').children)
  ).toBe('Take $x^2$ then\n\n$\\sum x$');
});

it('recognises TeX delimiters, an explicit clipboard format and the app preview', () => {
  expect(
    valueToMathText(
      paste(clipboard(String.raw`Let \(x\) be $y$.\[x+y\]$$z$$`), 'question')
        .children
    )
  ).toBe('Let $x$ be $y$.\n\n$$x+y$$\n\n$$z$$');
  expect(formulaClipboard(clipboard('x2', '', 'x^2'))).toEqual([
    { type: 'inline', value: 'x^2' },
  ]);
  expect(
    paste(
      clipboard('', '<span data-tex="a+b" data-display="true"></span>'),
      'note'
    ).children
  ).toMatchObject([{ texExpression: 'a+b', type: 'equation' }]);
});

it('keeps a price beside a formula as text', () => {
  expect(
    pasteInNote(clipboard(String.raw`The shirt costs $5. Solve \(x^2=4\).`))
  ).toMatchObject([
    {
      children: [
        { text: 'The shirt costs $5. Solve ' },
        { texExpression: 'x^2=4', type: 'inline_equation' },
        { text: '.' },
      ],
      type: 'p',
    },
  ]);
});

it('keeps a formula longer than a typed one may be as its TeX', () => {
  const tex = 'x'.repeat(QUESTION_GRAPH_LATEX_MAX + 1);
  expect(
    paste(clipboard('', `<p>See <span data-tex="${tex}"></span></p>`), 'note')
      .children
  ).toMatchObject([{ children: [{ text: `See $${tex}$` }], type: 'p' }]);
  expect(pasteInNote(clipboard(`See $${tex}$ and $y$`))).toMatchObject([
    {
      children: [
        { text: `See $${tex}$ and ` },
        { texExpression: 'y', type: 'inline_equation' },
        { text: '' },
      ],
    },
  ]);
});

it('leaves non-math copies alone', () => {
  for (const text of [
    'costs $5 and $6',
    String.raw`\$4 and \$5`,
    'unclosed $x',
    'x + y',
    '`$x$`',
  ])
    expect(formulaClipboard(clipboard(text))).toBeUndefined();
});
