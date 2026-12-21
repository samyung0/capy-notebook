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

/** The note editor's plugins without its pasted-image path, by default
 * with formula paste; main's had none. */
function htmlInNote(html: string, plugins = MaterialKit) {
  const editor = createPlateEditor({
    plugins,
    value: [{ children: [{ text: '' }], type: 'p' }],
  });
  editor.tf.select({ offset: 0, path: [0, 0] });
  editor.tf.insertData(clipboard('', `<html><body>${html}</body></html>`));
  return editor.children;
}

const matrix = String.raw`<mjx-container class="MathJax" display="true"><mjx-math data-latex="\begin{array}{*{20}{r}}1&amp;2\\3&amp;4\end{array}"><mjx-mn data-latex="1">1</mjx-mn></mjx-math></mjx-container><br class="Apple-interchange-newline">`;
const source = String.raw`\begin{array}{rrrrrrrrrrrrrrrrrrrr}1&2\\3&4\end{array}`;

it('leaves the caret after a pasted inline formula, so typing goes on in the text', () => {
  const editor = paste(clipboard('1 2 3 4', matrix), 'inline');
  expect(editor.children).toMatchObject([
    { children: [{ text: '' }, { type: 'inline_equation' }, { text: '' }] },
  ]);
  expect(editor.selection?.anchor.path).toEqual([0, 2]);
});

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

it('reads a paste without formulas as main does, pictures in place', () => {
  const html =
    '<p>Before <img src="https://cdn.example/a.png"> after</p><ul><li>Step <img src="https://cdn.example/b.png"> done</li></ul>';
  const main = MaterialKit.filter(
    (plugin) => plugin.key !== 'capy-formula-paste'
  );
  const children = htmlInNote(html);
  expect(children).toEqual(htmlInNote(html, main));
  expect(children[0]).toMatchObject({
    children: [{ type: 'p' }, { type: 'img' }, { type: 'p' }],
    type: 'p',
  });
});

it('cuts a pasted paragraph around a display formula only', () => {
  expect(
    htmlInNote(
      '<p>So <span data-tex="x" data-display="true"></span> holds <img src="https://cdn.example/a.png"> here</p>'
    )
  ).toMatchObject([
    { children: [{ text: 'So' }], type: 'p' },
    { texExpression: 'x', type: 'equation' },
    {
      children: [
        { children: [{ text: 'holds ' }], type: 'p' },
        { type: 'img', url: 'https://cdn.example/a.png' },
        { children: [{ text: 'here' }], type: 'p' },
      ],
      type: 'p',
    },
  ]);
});

it('reads a paste whose formulas are all inline as main does, formulas in place', () => {
  expect(
    htmlInNote(
      '<p>Before <span data-tex="x"></span> <img src="https://cdn.example/a.png"> after</p>'
    )
  ).toMatchObject([
    {
      children: [
        {
          children: [
            { text: 'Before ' },
            { texExpression: 'x', type: 'inline_equation' },
            { text: ' ' },
          ],
          type: 'p',
        },
        { type: 'img', url: 'https://cdn.example/a.png' },
        { children: [{ text: 'after' }], type: 'p' },
      ],
      type: 'p',
    },
  ]);
});

it('keeps a list item cut around a formula in its list, numbered on', () => {
  expect(
    htmlInNote(
      '<ol><li>Step <span data-tex="x" data-display="true"></span> done</li><li>Next</li></ol>'
    )
  ).toEqual([
    {
      children: [{ text: 'Step' }],
      indent: 1,
      listStyleType: 'decimal',
      type: 'p',
    },
    {
      children: [{ text: '' }],
      indent: 1,
      texExpression: 'x',
      type: 'equation',
    },
    { children: [{ text: 'done' }], indent: 1, type: 'p' },
    {
      children: [{ text: 'Next' }],
      indent: 1,
      listStart: 2,
      listStyleType: 'decimal',
      type: 'p',
    },
  ]);
  expect(
    htmlInNote(
      '<ul><li><b>So</b> <span data-tex="x" data-display="true"></span> holds</li></ul>'
    )
  ).toEqual([
    {
      children: [{ bold: true, text: 'So' }],
      indent: 1,
      listStyleType: 'disc',
      type: 'p',
    },
    {
      children: [{ text: '' }],
      indent: 1,
      texExpression: 'x',
      type: 'equation',
    },
    { children: [{ text: 'holds' }], indent: 1, type: 'p' },
  ]);
});

it('keeps the marker of an item that opens with a formula, numbered on', () => {
  const display = '<span data-tex="x" data-display="true"></span>';
  expect(
    htmlInNote(`<ol><li>A</li><li>${display}</li><li>B</li></ol>`)
  ).toEqual([
    {
      children: [{ text: 'A' }],
      indent: 1,
      listStyleType: 'decimal',
      type: 'p',
    },
    {
      children: [{ text: '' }],
      indent: 1,
      listStart: 2,
      listStyleType: 'decimal',
      type: 'p',
    },
    {
      children: [{ text: '' }],
      indent: 1,
      texExpression: 'x',
      type: 'equation',
    },
    {
      children: [{ text: 'B' }],
      indent: 1,
      listStart: 3,
      listStyleType: 'decimal',
      type: 'p',
    },
  ]);
});

it('leaves no paragraph for the space between two formulas', () => {
  const two =
    'So <span data-tex="a" data-display="true"></span> <span data-tex="b" data-display="true"></span> holds';
  const cut = [
    { children: [{ text: 'So' }], type: 'p' },
    { texExpression: 'a', type: 'equation' },
    { texExpression: 'b', type: 'equation' },
    { children: [{ text: 'holds' }], type: 'p' },
  ];
  expect(htmlInNote(`<p>${two}</p>`)).toMatchObject(cut);
  expect(htmlInNote(two)).toMatchObject(cut);
  expect(
    htmlInNote(
      '<span data-tex="a" data-display="true"></span><br><br><span data-tex="b" data-display="true"></span>'
    )
  ).toMatchObject([cut[1], cut[2]]);
  expect(
    htmlInNote(
      '<p>So <span data-tex="a" data-display="true"></span> </p><p>next</p>'
    )
  ).toMatchObject([cut[0], cut[1], { children: [{ text: 'next' }] }]);
});

it('gives a formula pasted at a list item the item’s indent, numbered on', () => {
  const pasteAt = (data: DataTransfer) => {
    const editor = createPlateEditor({
      plugins: MaterialKit,
      value: [
        {
          children: [{ text: 'A' }],
          indent: 1,
          listStyleType: 'decimal',
          type: 'p',
        },
        {
          children: [{ text: 'C' }],
          indent: 1,
          listStart: 2,
          listStyleType: 'decimal',
          type: 'p',
        },
      ],
    });
    editor.tf.select({ offset: 1, path: [0, 0] });
    editor.tf.insertData(data);
    return editor.children;
  };
  const listed = [
    { children: [{ text: 'A' }], type: 'p' },
    { indent: 1, texExpression: 'x', type: 'equation' },
    { children: [{ text: 'C' }], indent: 1, listStart: 2, type: 'p' },
  ];
  expect(pasteAt(clipboard('$$x$$'))).toMatchObject(listed);
  expect(
    pasteAt(clipboard('', '<span data-tex="x" data-display="true"></span>'))
  ).toMatchObject(listed);
  // The text after the formula stays in the item too.
  const solved = [
    { children: [{ text: 'ASolve' }], type: 'p' },
    { indent: 1, texExpression: 'x', type: 'equation' },
    { children: [{ text: 'for x' }], indent: 1, type: 'p' },
    { children: [{ text: 'C' }], indent: 1, listStart: 2, type: 'p' },
  ];
  expect(
    pasteAt(
      clipboard(
        '',
        '<p>Solve <span data-tex="x" data-display="true"></span> for x</p>'
      )
    )
  ).toMatchObject(solved);
  expect(pasteAt(clipboard('Solve $$x$$ for x'))).toMatchObject(solved);
});

it('keeps an empty list item a formula paste goes into, numbered on', () => {
  const pasteInto = (data: DataTransfer) => {
    const editor = createPlateEditor({
      plugins: MaterialKit,
      value: [
        {
          children: [{ text: 'A' }],
          indent: 1,
          listStyleType: 'decimal',
          type: 'p',
        },
        {
          children: [{ text: '' }],
          indent: 1,
          listStart: 2,
          listStyleType: 'decimal',
          type: 'p',
        },
        {
          children: [{ text: 'C' }],
          indent: 1,
          listStart: 3,
          listStyleType: 'decimal',
          type: 'p',
        },
      ],
    });
    editor.tf.select({ offset: 0, path: [1, 0] });
    editor.tf.insertData(data);
    return editor.children;
  };
  const display = '<span data-tex="x" data-display="true"></span>';
  expect(
    pasteInto(clipboard('', `<p>Solve ${display} for x</p>`))
  ).toMatchObject([
    { children: [{ text: 'A' }] },
    {
      children: [{ text: 'Solve' }],
      indent: 1,
      listStart: 2,
      listStyleType: 'decimal',
    },
    { indent: 1, texExpression: 'x', type: 'equation' },
    { children: [{ text: 'for x' }], indent: 1 },
    { children: [{ text: 'C' }], listStart: 3 },
  ]);
  expect(pasteInto(clipboard('', display))).toMatchObject([
    { children: [{ text: 'A' }] },
    {
      children: [{ text: '' }],
      indent: 1,
      listStart: 2,
      listStyleType: 'decimal',
    },
    { indent: 1, texExpression: 'x', type: 'equation' },
    { children: [{ text: 'C' }], listStart: 3 },
  ]);
});

it('keeps an empty to-do item an embed and formula paste goes into', () => {
  const editor = createPlateEditor({
    plugins: MaterialKit,
    value: [
      {
        checked: false,
        children: [{ text: '' }],
        indent: 1,
        listStyleType: 'todo',
        type: 'p',
      },
    ],
  });
  editor.tf.select({ offset: 0, path: [0, 0] });
  editor.tf.insertFragment([
    { children: [{ text: '' }], html: '<b>x</b>', type: 'html_embed' },
    { children: [{ text: '' }], texExpression: 'x', type: 'equation' },
  ]);
  expect(editor.children).toMatchObject([
    { checked: false, children: [{ text: '' }], listStyleType: 'todo' },
    { type: 'html_embed' },
    { indent: 1, type: 'equation' },
  ]);
  expect(editor.children[1]).not.toHaveProperty('checked');
});

it('reads a tab after a pasted list marker as main does', () => {
  expect(pasteInNote(clipboard('-\t$$x$$\n- b'))).toMatchObject([
    { listStyleType: 'disc' },
    { texExpression: 'x', type: 'equation' },
    { children: [{ text: 'b' }], listStyleType: 'disc' },
  ]);
});

it('gives a formula pasted onto a selected formula in a list its indent', () => {
  const formula = {
    children: [{ text: '' }],
    indent: 1,
    texExpression: 'x',
    type: 'equation',
  };
  const editor = createPlateEditor({
    plugins: MaterialKit,
    value: [
      {
        children: [{ text: 'A' }],
        indent: 1,
        listStyleType: 'decimal',
        type: 'p',
      },
      formula,
      {
        children: [{ text: 'C' }],
        indent: 1,
        listStart: 2,
        listStyleType: 'decimal',
        type: 'p',
      },
    ],
  });
  editor.tf.select([1]);
  editor.tf.insertData(clipboard('$$y$$'));
  expect(editor.children).toMatchObject([
    { children: [{ text: 'A' }] },
    { texExpression: 'x' },
    { indent: 1, texExpression: 'y', type: 'equation' },
    { children: [{ text: 'C' }], listStart: 2 },
  ]);
});

it('keeps a display that opens a pasted Markdown list item in the item, as Import does', () => {
  expect(
    pasteInNote(clipboard('1. a\n2. $$\n   x\n   $$\n3. b'))
  ).toMatchObject([
    { children: [{ text: 'a' }], indent: 1, listStyleType: 'decimal' },
    { children: [{ text: '' }], indent: 1, listStart: 2 },
    { indent: 1, texExpression: 'x', type: 'equation' },
    { children: [{ text: 'b' }], indent: 1, listStart: 3 },
  ]);
});

it('starts the text beside a formula without a space outside a paragraph too', () => {
  const cut = [
    { children: [{ text: 'So' }], type: 'p' },
    { texExpression: 'x', type: 'equation' },
    { children: [{ text: 'holds' }], type: 'p' },
  ];
  const display = '<span data-tex="x" data-display="true"></span>';
  expect(htmlInNote(`So ${display} holds`)).toMatchObject(cut);
  expect(
    htmlInNote(`<table><tr><td>So ${display} holds</td></tr></table>`)[1]
  ).toMatchObject({
    children: [{ children: [{ children: cut, type: 'td' }], type: 'tr' }],
    type: 'table',
  });
});

it('takes a Wikipedia formula once, without its picture', () => {
  const children = pasteInNote(
    clipboard(
      'Area πr2 grows.',
      '<html><body><p>Area <span class="mwe-math-element"><span class="mwe-math-mathml-inline mwe-math-mathml-a11y" style="display: none;"><math alttext="{\\displaystyle \\pi r^{2}}"><semantics><mi>π</mi><annotation encoding="application/x-tex">{\\displaystyle \\pi r^{2}}</annotation></semantics></math></span><img src="https://wikimedia.org/api/rest_v1/media/math/render/svg/1" class="mwe-math-fallback-image-inline" alt="{\\displaystyle \\pi r^{2}}"></span> grows.</p></body></html>'
    )
  );
  expect(children).toMatchObject([
    {
      children: [
        { text: 'Area ' },
        {
          texExpression: '{\\displaystyle \\pi r^{2}}',
          type: 'inline_equation',
        },
        { text: ' grows.' },
      ],
      type: 'p',
    },
  ]);
  expect(children).toHaveLength(1);
});

it('takes a copied display formula as inline math in an answer', () => {
  const editor = createPlateEditor({
    plugins: [
      InlineEquationPlugin,
      EquationPlugin,
      formulaPastePlugin('inline'),
    ],
    value: [{ children: [{ text: '' }], type: 'p' }],
  });
  editor.tf.select({ offset: 0, path: [0, 0] });
  // A native fragment copied from a question's text.
  editor.tf.insertFragment([
    { children: [{ bold: true, text: 'Given' }], type: 'p' },
    { children: [{ text: '' }], texExpression: 'x^2', type: 'equation' },
  ]);
  expect(valueToMathText(editor.children)).toBe('**Given**\n\n$x^2$');
});
