import { parseHTML } from 'linkedom';
import { createPlateEditor } from 'platejs/react';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { formulaClipboard } from '@/features/materials/formulaClipboard';
import { valueToMathText } from '@/features/questions/mathTextValue';
import { EquationPlugin, InlineEquationPlugin } from './equationPlugins';
import { formulaPastePlugin } from './formulaPaste';

beforeAll(() => {
  const { window } = parseHTML('<html><body></body></html>');
  for (const key of ['document', 'Node', 'Element'] as const)
    vi.stubGlobal(key, window[key]);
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

it('keeps inline MathJax and KaTeX in prose, ignoring the duplicate visual layer', () => {
  const data = clipboard(
    'wrong',
    '<p>Let <mjx-container><mjx-math data-latex="a_i">ai</mjx-math></mjx-container> equal <span class="katex"><math><semantics><mi>b</mi><annotation encoding="application/x-tex">b^2</annotation></semantics></math><span class="katex-html">b2</span></span>.</p>'
  );
  expect(valueToMathText(paste(data, 'question').children)).toBe(
    'Let $a_i$ equal $b^2$.'
  );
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
    formulaClipboard(
      clipboard('', '<span data-tex="a+b" data-display="true"></span>')
    )
  ).toEqual([{ type: 'display', value: 'a+b' }]);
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
