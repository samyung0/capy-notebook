/** The JS side of the agent markdown parity test (todo-markdown-rust.md):
 * the editor's import (`convertAgentMarkdown`) over the corpus, each source's
 * document and fence drafts or its error. results.json.gz in the notes
 * crate's fixtures holds the answers the Rust import (crates/notes
 * src/markdown) is held to; markdownParity.test.ts holds them to this import,
 * and `pnpm run gen:markdown-parity` writes them again. The corpus is the
 * cases below and the frozen real-world pages in documents.json.gz. */
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { LIST_INDENT_MAX } from '@/features/materials/document';
import { convertAgentMarkdown } from './markdownConvert';

const ROOT = new URL('../../../', import.meta.url);
const FIXTURES = new URL(
  'collaboration-rs/crates/notes/fixtures/markdown/',
  ROOT
);
export const RESULTS = new URL('results.json.gz', FIXTURES);
const DOCUMENTS = new URL('documents.json.gz', FIXTURES);
/** remark-emoji's names for the Rust import (src/markdown/emoji.rs). */
export const EMOJI_TABLE = new URL(
  'collaboration-rs/crates/notes/src/markdown/emoji_names.rs',
  ROOT
);

export type ParityCase = { name: string; result: unknown; source: string };

const fence = (lang: string, body: string) => `\`\`\`${lang}\n${body}\n\`\`\``;
const lines = (...parts: string[]) => parts.join('\n');
const blocks = (...parts: string[]) => parts.join('\n\n');

const chart = {
  kind: 'bar',
  labels: ['A', 'B'],
  series: [{ name: 'n', values: [1, 2] }],
  title: 'Counts',
  type: 'chart',
};
const plot = {
  series: [
    {
      name: 's',
      points: [
        [0, 0],
        [1, 1],
      ],
    },
  ],
  title: 'Line',
  type: 'plot',
  xTitle: 'x',
  yTitle: 'y',
};
const graph = {
  board: { axis: true, bbox: [-4, 9, 4, -1], grid: true },
  description: 'y = x²',
  elements: [
    { id: 'f', latex: 'y=x^{2}', type: 'expression' },
    { coords: [1, 1], id: 'A', name: 'A', type: 'point' },
    { coords: [2, 4], id: 'B', name: 'B', type: 'point' },
    { dash: true, id: 'AB', points: ['A', 'B'], type: 'segment' },
  ],
  height: 320,
  type: 'graph',
  width: 480,
};
/** A graph holding every element kind and point rule, each object's keys
 * out of the schema's order and its trimmed texts padded, so the zod output
 * the import keeps (key order, trims) is held too. JSON text, not an object:
 * the formatter sorts an object literal's keys. */
const everyElement = [
  '{"width":480,"type":"graph","height":320,"elements":[',
  '{"type":"point","name":"A","id":"A","coords":[0,0]},',
  '{"type":"point","name":"B","id":"B","coords":[2,0],"hidden":false},',
  '{"type":"point","id":"C","dotless":true,"coords":[1,2]},',
  '{"type":"expression","hidden":true,"latex":"y=x","id":"f","dash":true},',
  '{"type":"line","points":["A","B"],"id":"L"},',
  '{"type":"segment","ticks":2,"points":["A","C"],"measure":true,"label":"s","id":"AC","arrow":true,"dash":false},',
  '{"type":"circle","radius":1,"id":"c","center":"A"},',
  '{"type":"point","rule":{"t":0.5,"of":"L","kind":"on"},"id":"P","coords":[1,0]},',
  '{"type":"point","rule":{"of":["L","c"],"kind":"cross"},"id":"Q","coords":[1,0]},',
  '{"type":"point","rule":{"pick":1,"of":"c","kind":"touch","from":"C"},"id":"R","coords":[1,1]},',
  '{"type":"point","rule":{"turn":1,"of":["A","B"],"kind":"equal","from":"C"},"id":"S","coords":[2,2]},',
  '{"type":"point","rule":{"of":"L","kind":"angle","from":"A","far":2,"clockwise":true,"at":"B"},"id":"T","coords":[3,1]},',
  '{"type":"text","text":"  a label  ","id":"t","coords":[0,1],"hidden":true},',
  '{"type":"angle","reflex":false,"points":["B","A","C"],"id":"ang","arcs":1,"measure":true},',
  '{"type":"arc","points":["B","C"],"id":"arc","clockwise":true,"center":"A"},',
  '{"type":"sector","shade":true,"points":["B","C"],"id":"sec","center":"A"},',
  '{"type":"polygon","shade":true,"points":["A","B","C"],"id":"poly"},',
  '{"type":"polyline","coords":[[0,0],[1,1]],"id":"pl","arrow":true},',
  '{"type":"curve","handles":[[[0,0],[0,1]],[[1,1],[1,2]]],"coords":[[0,0],[1,1]],"id":"cu"},',
  '{"type":"ellipse","radii":[1,2],"id":"el","center":[0,0]},',
  '{"type":"formula","latex":"x^2","id":"fo","coords":[1,1]}',
  '],"description":"  every element  ","board":{"polar":false,"grid":true,"bbox":[-4,4,4,-4],"axis":true}}',
].join('');
const tableView = {
  columns: [
    { id: 'book', kind: 'title', name: 'Book' },
    {
      id: 'status',
      kind: 'select',
      name: 'Status',
      options: [{ color: 'green', id: 'read', name: 'Read' }],
    },
    { id: 'pages', kind: 'number', name: 'Pages' },
  ],
  rows: [{ book: 'Dune', id: 'r1', pages: 412, status: 'read' }],
  title: 'Reading list',
  views: [{ id: 'table', kind: 'table', name: 'All' }],
};

/** Plate's MDX output for each block it writes: agent markdown is read
 * without MDX, so each stays text. */
const MDX_BLOCKS = [
  '<callout icon="💡" variant="info">\nA callout\n</callout>',
  '<column_group>\n<column width="50%">\nleft\n</column>\n<column width="50%">\nright\n</column>\n</column_group>',
  '<toc />',
  'Some <mark>marked</mark>, <u>under</u>, <kbd>K</kbd>, <sub>2</sub> and <sup>3</sup>.',
  '<span style="color: red;">red</span> <span style="font-size: 20px;">big</span>',
  '<date value="2026-12-11" />',
  '<comment>noted</comment>',
  '<video src="https://youtu.be/x" />\n\n<audio src="a.mp3" />\n\n<file src="f.pdf" name="f" />',
  '<media_embed src="https://example.com/e" />',
  '<block id="b1">\nA paragraph with an id.\n</block>',
];

/** Synthetic sources: every node and mark the import makes, the fences, the
 * URL rules, emoji, and hostile input (some past the Rust import's cost
 * bounds, which its test lists). */
export function syntheticCases(): [string, string][] {
  const deepList = (depth: number) =>
    Array.from(
      { length: depth },
      (_, level) => `${'  '.repeat(level)}- level ${level + 1}`
    ).join('\n');
  return [
    /* ------------------------------------------------ nodes and marks */
    [
      'headings and marks',
      blocks(
        '# H1',
        '## H2 *em* **strong** ~~del~~ `code`',
        '### H3',
        '#### H4',
        '##### H5',
        '###### H6',
        'Plain with **bold _nested italic_** and ***both*** and __under__.',
        'Setext one\n===',
        'Setext two\n---',
        '#',
        '####### seven is text'
      ),
    ],
    [
      'paragraph breaks',
      blocks(
        'two spaces  \nhard break',
        'backslash\\\nhard break',
        'soft\nbreak',
        '*em*\nafter a mark',
        '`code`\nafter code',
        'x <br /> y and <br/> z',
        '<br />',
        '​',
        'a​b'
      ),
    ],
    [
      'lists',
      blocks(
        '- one\n- two\n  - nested\n    - deeper\n- three',
        '1. first\n2. second\n   1. inner',
        '3. three\n4. four',
        '0. zero\n1. one',
        '- [ ] todo\n- [x] done\n- plain after todo',
        '* star\n+ plus',
        '1) paren\n2) paren',
        '-\n- after empty',
        '- loose\n\n- items\n\n  with two paragraphs'
      ),
    ],
    [
      'list items holding blocks',
      blocks(
        '- # heading item',
        '- ```js\n  code item\n  ```',
        '- > quote item',
        '- $$\n  x^2\n  $$',
        '1. a\n2. $$\n   x\n   $$\n   after\n3. b',
        '- [ ] a\n- $$\n  y\n  $$\n- c',
        '- - $$\n    x\n    $$\n- b',
        '1. - $$\n     x\n     $$\n2. b',
        '- | a |\n  |---|\n  | 1 |',
        '- ---',
        '- - - nested markers\n  - next',
        '- > - > alternating',
        '- ![i](figure:fig_1)\n- ![u](https://x.test/u.png)\n- text'
      ),
    ],
    [
      'code fences',
      blocks(
        '```ts\nconst x: number = 1;\n```',
        '```\nplain\n```',
        '    indented code\n    more',
        '```python title="a.py"\ndef f():\n    return 1\n```',
        '~~~\ntilde\n~~~',
        '```\nunclosed fence\nruns to the end'
      ),
    ],
    [
      'tables',
      blocks(
        '| a | b | c |\n|:--|:-:|--:|\n| 1 | **2** | `3` |\n| [l](https://x.test) | $x$ | |',
        '| pipe \\| escaped | `a\\|b` |\n|---|---|\n| x | y |',
        '| uneven |\n|---|\n| a | b | c |',
        'a | b\n--|--\n1 | 2',
        '| ![f](figure:fig_2) cell |\n|---|\n| <b>html</b> |',
        '| only header |\n|---|'
      ),
    ],
    [
      'quote and rule',
      blocks(
        '> quoted\n> **line**',
        '---',
        '***',
        '> nested\n>> deeper\n>>> deepest',
        '>',
        '> - list in quote\n> - two',
        '> # heading in quote\n> ```\n> code\n> ```',
        '> <span>html</span> text'
      ),
    ],
    [
      'math',
      blocks(
        'Inline $x^2 + y_1$ and $$a$$ inline.',
        '$$\n\\int_0^1 x\\,dx\n$$',
        '$$ meta\nx\n$$',
        'Price $5 and $6 dollars.',
        'Escaped \\$x\\$ dollars.',
        '$unclosed math',
        '$$\nunclosed display'
      ),
    ],
    [
      'html',
      blocks(
        '<div>raw <b>html</b></div>',
        'text <sub>sub</sub> <sup>sup</sup> <kbd>k</kbd>',
        '<!-- a comment -->',
        '<script>alert(1)</script>',
        '<pre>\npre\n\nblock\n</pre>',
        'inline <!-- c --> comment'
      ),
    ],
    [
      'escapes and references',
      'Smile \\*not em\\* and &amp; &copy; &#169; &#x1F600; &bogus; \\\\ \\[x\\]',
    ],
    [
      'footnotes',
      blocks(
        'Text with a note[^1] and another[^Note].',
        '[^1]: The note.',
        '[^Note]: - a list\n    - in a note',
        '[^x]: > quoted note',
        'Undefined [^missing] stays text.'
      ),
    ],
    [
      'definitions and references',
      blocks(
        'A [full][ref], a [collapsed][] and a [shortcut] reference.',
        'An ![image][ref] reference.',
        '[ref]: https://example.com "Title"',
        '[collapsed]: /c',
        '[shortcut]: /s',
        'Kept text.'
      ),
    ],
    ['only a definition', '[ref]: https://example.com'],
    ['only references', '[a]\n\n[a]: /x'],
    ['empty', ''],
    ['whitespace', '   \n\n  \n'],
    ['unicode', 'é 中文 😀 ​ zero-width and RTL שלום, combining é, 𝔘 astral'],
    ['long paragraph', 'word '.repeat(5000)],
    ['deep list', deepList(LIST_INDENT_MAX + 4)],
    [
      'mixed',
      blocks(
        '# Notes',
        'Some **bold** text.',
        '- item with `code` and $m$\n- [link](https://x.test)',
        fence('mermaid', 'graph TD\n  A-->B'),
        '| k | v |\n|---|---|\n| a | 1 |',
        '> tip: quote',
        fence('quiz', 'questions:\n  - id: q1\n    labels: letters')
      ),
    ],
    /* ------------------------------------------------------ MDX blocks */
    ...MDX_BLOCKS.map((block, index): [string, string] => [
      `mdx block ${index + 1}`,
      block,
    ]),
    [
      'mdx-ish',
      '<Callout type="info">Hello</Callout>\n\n{1 + 1}\n\nimport x from "y"',
    ],
    /* --------------------------------------------------------- emoji */
    [
      'emoji',
      blocks(
        'Smile :smile: :+1: :-1: :heart: :tada:',
        ':smile::smile: and :foo:smile: and :Smile: and :not_an_emoji:',
        '# :rocket: heading',
        '[:link: text](https://x.test)',
        '`:smile:` stays code and **:fire:** is bold',
        '| :star: |\n|---|\n| :moon: |',
        'trailing :smile:\nnext line'
      ),
    ],
    /* ---------------------------------------------- links and images */
    [
      'links',
      blocks(
        '[text](https://example.com "title") and <https://auto.link> and <mailto:a@b.co>',
        'www.example.com and a@b.co and https://bare.example/path?q=1.',
        '[js](javascript:alert(1)) [data](data:text/html,x) [ftp](ftp://x.test/f)',
        '[rel](/notes/a) [proto](//cdn.example/x) [hash](#section) [heading](#%20x)',
        '[mail](mailto:someone@example.com) [tel](tel:+15550100) [upper](HTTPS://EXAMPLE.COM)',
        '[space](</a b>) [unicode](https://例え.jp/パス) [encoded](https://x.test/a%20b) [bad%](https://x.test/%zz)',
        '[empty]() [](https://x.test/empty-text) [ws]( https://x.test/ws )',
        '[localhost](http://localhost:3000/x) [noTld](https://intranet) [ip](http://127.0.0.1/)',
        '**[bold link](https://x.test)** and [**bold** inside](https://x.test)'
      ),
    ],
    [
      'images',
      blocks(
        '![A leaf](figure:fig_1)',
        '![Small](figure:fig_2 "small") ![Normal](asset:ea_1 "normal")',
        '![Tangent figure](https://cdn.example/t.png)',
        '![dot](data:image/png;base64,iVBORw0KGgo=) and ![x](javascript:alert(1))',
        '![](https://x.test/no-alt.png)',
        '![alt *with* `marks`](https://x.test/m.png)',
        '> ![q](https://x.test/q.png)',
        '[![nested](figure:fig_3)](https://x.test)',
        'Text ![inline](figure:fig_4) more text',
        '![bad ref](figure:has space)'
      ),
    ],
    /* ---------------------------------------------------------- fences */
    [
      'quiz and mermaid',
      blocks(
        '## Mini check',
        fence('quiz', 'questions:\n  - {id: q1}'),
        fence('mermaid', 'flowchart LR\n  A --> B')
      ),
    ],
    [
      'flashcards',
      fence(
        'flashcards',
        'cards:\n  - front: Q1\n    back: A1\n  - front: Q2\n    back: A2'
      ),
    ],
    [
      'quiz values',
      fence(
        'quiz',
        lines(
          'questions:',
          '  - id: q1',
          '    marks: 2',
          '    ratio: 1.50',
          '    big: 12345678901234567890',
          '    hex: 0x1F',
          '    oct: 0o17',
          '    inf: .inf',
          '    nan: .nan',
          '    yes: yes',
          '    on: True',
          '    none: ~',
          '    empty:',
          '    date: 2026-12-11',
          '    quoted: "it\'s \\u00e9"',
          "    single: 'it''s'",
          '    block: |',
          '      line one',
          '      line two',
          '    folded: >-',
          '      folded',
          '      text',
          '    list: [1, two, {three: 3}]',
          '    anchor: &a {x: 1}',
          '    alias: *a',
          '    tagged: !!str 12',
          '    1: numeric key',
          '    0: zero key'
        )
      ),
    ],
    ['bad quiz yaml', fence('quiz', 'questions: [unclosed')],
    ['quiz duplicate keys', fence('quiz', 'questions:\n  - id: a\n    id: b')],
    [
      'quiz two documents',
      fence('quiz', 'questions: [a]\n---\nquestions: [b]'),
    ],
    ['empty quiz', fence('quiz', 'questions: []')],
    ['blank quiz', fence('quiz', '   ')],
    ['quiz not a map', fence('quiz', '- a\n- b')],
    ['bad cards', fence('flashcards', 'cards:\n  - front: only')],
    [
      'blank card face',
      fence('flashcards', 'cards:\n  - {front: " ", back: b}'),
    ],
    ['cards not yaml', fence('flashcards', 'cards: [')],
    [
      'second fence fails',
      blocks(
        fence('quiz', 'questions: [a]'),
        fence('flashcards', 'cards:\n  - {front: a, back: b}'),
        fence('quiz', 'questions: 3')
      ),
    ],
    ['html embed', fence('html-embed', '<p>Hello</p>')],
    [
      'html embed caption',
      fence(
        'html-embed',
        'caption: Tangent\nhtml: |\n  <svg id="fig"></svg>\n  <script>draw(40)</script>'
      ),
    ],
    [
      'html embed keeps its source',
      blocks(
        fence(
          'html-embed',
          'caption: Loop\nhtml: |\n  <label for="n" class="k">n</label>\n  <script>for(var i=0;i<3;i++){var b=i}</script>'
        ),
        'Prose with {2, 3} and a stray < sign.'
      ),
    ],
    ['html embed not yaml', fence('html-embed', 'caption: [unclosed\nhtml: x')],
    [
      'html embed caption not text',
      fence('html-embed', 'caption: [a]\nhtml: x'),
    ],
    ['html embed empty caption', fence('html-embed', 'caption: ""\nhtml: x')],
    ['html embed too big', fence('html-embed', `html: ${'x'.repeat(70_000)}`)],
    [
      'ten html embeds',
      Array.from({ length: 10 }, () =>
        fence('html-embed', 'html: <p>x</p>')
      ).join('\n\n'),
    ],
    [
      'too many embeds',
      Array.from({ length: 11 }, () => fence('html-embed', '<p>x</p>')).join(
        '\n\n'
      ),
    ],
    [
      'embed count reads every line',
      blocks(
        ...Array.from({ length: 10 }, () => fence('html-embed', 'html: x')),
        '  ````html-embed-ish\n  x\n  ````'
      ),
    ],
    ['chart', fence('chart', JSON.stringify(chart))],
    [
      'chart trimmed labels',
      fence(
        'chart',
        JSON.stringify({ ...chart, description: ' d ', labels: [' A ', 'B'] })
      ),
    ],
    ['plot', fence('plot', JSON.stringify(plot))],
    ['graph', fence('graph', JSON.stringify(graph, null, 2))],
    ['graph every element', fence('graph', everyElement)],
    ['chart not json', fence('chart', '{"type": "chart",')],
    ['chart wrong type', fence('chart', JSON.stringify(plot))],
    ['chart invalid', fence('chart', JSON.stringify({ ...chart, extra: 1 }))],
    ['table view', fence('table-view', JSON.stringify(tableView))],
    ['table view kept as code', fence('table-view', '{"title": "cut')],
    [
      'mermaid in a quote',
      `> ${fence('mermaid', 'graph TD\n  A-->B').replace(/\n/g, '\n> ')}`,
    ],
    [
      'quiz in a list',
      `- ${fence('quiz', 'questions: [a]').replace(/\n/g, '\n  ')}`,
    ],
    [
      'html embed in a quote',
      `> ${fence('html-embed', 'html: x').replace(/\n/g, '\n> ')}`,
    ],
    [
      'fence languages',
      blocks(
        fence('Mermaid', 'x'),
        fence('quiz2', 'x'),
        fence('html-embedded', 'x')
      ),
    ],
    /* --------------------------------------------------------- hostile */
    [
      'unbalanced delimiters',
      blocks(
        '**open bold',
        '*open em',
        '~~open del',
        '[open link',
        '![open image',
        '`open code',
        '$open math',
        '<open tag',
        '**a *b** c*'
      ),
    ],
    [
      'broken jsx',
      blocks(
        '<Callout type="info">\nunclosed',
        '</closing>',
        '<div',
        '<a href="x">link</b>',
        '<x y={1}>text</x>'
      ),
    ],
    [
      'control characters',
      'nul \u0000 here\r\ncr\rlf\n\ttab and \u000b vertical \u000c feed',
    ],
    ['bom', '﻿# heading after a BOM'],
    [
      'multibyte at delimiters',
      blocks(
        '**é**中*文*~~😀~~',
        '`é`$é$[é](https://é.test)',
        '# é\n\n> é\n\n- é\n\n| é |\n|---|\n| 😀 |',
        ':é: :😀:smile:'
      ),
    ],
    ['quotes at the limit', `${'>'.repeat(16)} sixteen`],
    ['lists and quotes alternate', `- ${'> - '.repeat(20)}deep`],
    ['emphasis nesting', `${'*a '.repeat(200)}x${' a*'.repeat(200)}`],
    [
      'long delimiter runs',
      `${'*'.repeat(60)}a${'*'.repeat(60)} and ${'_'.repeat(40)} blank`,
    ],
    ['many brackets', '[a]'.repeat(3000)],
    ['many headings', '# h\n'.repeat(4000)],
    [
      'wide table',
      `|${'a|'.repeat(300)}\n|${'-|'.repeat(300)}\n|${'x|'.repeat(300)}`,
    ],
    [
      'big paragraph',
      'Some **bold** and *em* text, $x$ and [l](https://x.test). '.repeat(1500),
    ],
    ['deep blockquote list', `${'> '.repeat(15)}- a\n${'> '.repeat(15)}  - b`],
    ['lazy continuation', '> quote\nlazy line\n- item\nlazy item'],
    /* ------------------------------ the port's review (2026-12-11) */
    [
      'hashes leading a heading',
      blocks(
        '### #5 Margin banners',
        '## # x',
        '## ##x',
        '## #',
        '# a # #',
        '> ### #1 pick',
        '- ## #2 pick'
      ),
    ],
    [
      'urls as link text',
      blocks(
        '[https://example.com/docs](https://example.com/docs)',
        '[www.x.com](https://www.x.com) and **[https://a.test](https://a.test)**',
        '| [https://b.test](https://b.test) |\n|---|\n| c |',
        '[see www.example.com now](https://y.test) and https://a.test/b_c_d'
      ),
    ],
    [
      'urls left in text',
      blocks(
        'https\\://x.test and www\\.x.test',
        '[www.x.test] and [a](www.y.test)',
        'mail me: someone@example.com or mailto:x@y.zz',
        'xmpp:someone@example.com/res and /a.b@c.de'
      ),
    ],
    [
      'items after unclosed raw text',
      blocks(
        '1. ```\n- x',
        '- <!-- note\n1. next',
        '1) <!--\n-',
        '1. <pre>\n- x'
      ),
    ],
    [
      'quiz yaml tags and alias keys',
      fence(
        'quiz',
        lines(
          'questions:',
          '  - id: q1',
          '    flt: !!float 3',
          '    int: !!int 0x1F',
          '    bin: !!binary aGk=',
          '    set: !!set {a, b}',
          '  - &k key: 1',
          '    *k : 2'
        )
      ),
    ],
    [
      'quiz alias weight at first use',
      fence(
        'quiz',
        lines(
          'a: &a x',
          ...Array.from({ length: 50 }, (_, n) => `b${n}: &b${n} [*a]`),
          'questions: [*b0, *b0, *b0]'
        )
      ),
    ],
    /* ------------------------- the port's second review (2026-12-11) */
    [
      'indented headings',
      blocks(
        ' # One',
        '  ## Setup',
        '   ### Three ###',
        ' # #',
        '- item\n\n   ## In an item',
        '1. step\n   ### Under a step',
        '>  # In a quote',
        '> > ## Nested quote',
        '    # code, not a heading'
      ),
    ],
    [
      'emphasis beside symbols',
      blocks(
        '**Tip:**💡 use it',
        '**Tip:**✓ use it',
        '**Cost:**€5',
        '*a*💡 and 💡*:b*',
        '**Note:**➡️ next'
      ),
    ],
    ['lazy last line: raw text', '> quote\n<'],
    ['lazy last line: tilde', '- item\n~'],
    [
      'table rows without pipes',
      blocks(
        '| a | b |\n|---|---|\n| 1 | 2 |\nplain row\n*em* row\n- a list ends it',
        '|a|\n|-|\n||||||',
        '> | a |\n> |---|\n> |x|\n> y\n|lazy|'
      ),
    ],
    [
      'tables without leading pipes',
      blocks(
        '**Name** | **Value**\n--- | ---\n**a** | 1\n`b` | 2\n$x$ | 3\n#c | 4\nend | 5\nitem | 6',
        '_a_ | b\n-|-\n~c | d\n{e} | f'
      ),
    ],
    /* -------------------------- the port's third review (2026-12-11) */
    [
      'code padded by line endings',
      blocks(
        '` a\n` and $ |\n$ x',
        '`\na\n` and `\r\na\r\n`',
        '` \n ` stays',
        '> ` a\n> `'
      ),
    ],
    ['code padded by a line ending, last in a quote', '>$ |\n$'],
    [
      'lines after a setext heading in a quote',
      blocks('>a\n>-\nb', '- a\n  ---\nb', '>[a]: b\n>===\nc'),
    ],
    ['a lazy last line after a setext heading', '>e\n>-\n_'],
    ['a last line after a setext heading in an item', '- a\n  -\n|'],
    /* ---------------------------- the port's final review (2026-12-11) */
    [
      'underlines under definitions and headings',
      blocks(
        'Chapter 1\n=========\n---\nSection\n-------\nText.',
        'Title\n---\n---\nIntro\n---',
        '[1]: https://a.test\n---\nSummary\n---',
        '[c]:d\n-\na\n-',
        'e\n-\n--\no\n-',
        '[a]: b\n  ===\nc\n---',
        'a\n---\n   ---\nb\n---'
      ),
    ],
    [
      'underlines under definitions in containers',
      blocks(
        '>[a]: b\n>===\nx\n>[c]: d\n>===\nx',
        '>[a]: b\n> ===\n> c\n> ---',
        '>[a]: b\n>---\nc',
        '- [c]:d\n[a]: b\n  ===\nx',
        '-\n   [c]:d\n   ===\nx',
        '_\n>[a]: b\n>===\nChapter 1'
      ),
    ],
    [
      'a rule under definitions, last',
      '[1]: https://a.test\n---\nSummary\n---\n',
    ],
  ];
}

/** Element ids renamed by first occurrence in document order (they are
 * random). */
function normalizeIds(nodes: unknown[], ids = new Map<string, string>()) {
  for (const node of nodes) {
    if (typeof node !== 'object' || node === null) continue;
    const element = node as { children?: unknown; id?: unknown };
    if (!Array.isArray(element.children)) continue;
    if (typeof element.id === 'string') {
      if (!ids.has(element.id)) ids.set(element.id, `id${ids.size}`);
      element.id = ids.get(element.id);
    }
    normalizeIds(element.children, ids);
  }
}

/** The import's answer for `source`, as JSON reads it back. */
export function convertCase(source: string): unknown {
  let result: unknown;
  try {
    result = JSON.parse(JSON.stringify(convertAgentMarkdown(source)));
  } catch (error) {
    return { error: (error as Error).message };
  }
  normalizeIds((result as { document: { value: unknown[] } }).document.value);
  return result;
}

/** The frozen real-world pages (repository markdown as it was). */
function documents(): [string, string][] {
  const pages = JSON.parse(
    gunzipSync(readFileSync(DOCUMENTS)).toString('utf8')
  ) as { name: string; source: string }[];
  return pages.map(({ name, source }) => [name, source]);
}

export function parityCases(): ParityCase[] {
  return [...syntheticCases(), ...documents()].map(([name, source]) => ({
    name,
    result: convertCase(source),
    source,
  }));
}

/** The shortcode table remark-emoji reads (node-emoji's, from emojilib) as
 * the Rust module emoji_names.rs, sorted by name for a binary search. */
export function emojiTable(): string {
  // remark-emoji's own copy of node-emoji (pnpm keeps it beside the real
  // package, not in the root node_modules).
  const remarkEmoji = realpathSync(
    fileURLToPath(new URL('node_modules/remark-emoji/package.json', ROOT))
  );
  const fromNodeEmoji = createRequire(
    createRequire(remarkEmoji).resolve('node-emoji')
  );
  const emojilib = fromNodeEmoji('emojilib') as {
    lib: Record<string, { char: string }>;
  };
  const version = (
    fromNodeEmoji('emojilib/package.json') as { version: string }
  ).version;
  const rows = Object.entries(emojilib.lib)
    .map(([name, { char }]) => [name, char])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(
      ([name, char]) =>
        `    (${JSON.stringify(name)}, ${JSON.stringify(char)}),`
    );
  return [
    `//! Generated by \`pnpm run gen:markdown-parity\` from emojilib ${version} (MIT),`,
    '//! the shortcode names node-emoji gives remark-emoji. Do not edit.',
    '',
    'pub(super) const EMOJI: &[(&str, &str)] = &[',
    ...rows,
    '];',
    '',
  ].join('\n');
}

export function storedCases(): ParityCase[] {
  return JSON.parse(gunzipSync(readFileSync(RESULTS)).toString('utf8'));
}
