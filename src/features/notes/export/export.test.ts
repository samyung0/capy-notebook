const CUSTOM_SYNTAX = /```(?:quiz|flashcards)|<video|<column/;

import { describe, expect, it, vi } from 'vitest';
import {
  flashcardsNode,
  htmlEmbedNode,
  type MaterialValue,
  mermaidNode,
  quizNode,
} from '@/features/materials/document';
import {
  exampleAnswers,
  exampleQuestion,
} from '@/features/questions/questionFixtures';
import { bioNotes } from '@/mocks/noteContent/bio';
import { embeddedSeeds } from '@/mocks/noteContent/helpers';
import { markdownToDocument } from '../markdownConvert';
import { tracker } from '../tableView/testFixtures';
import { exportLabels } from './client';
import { element, flattenStudyBlocks, paragraph } from './content';
import { renderExport } from './render';

const labels = exportLabels();
const image = {
  data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  height: 1,
  width: 1,
};
const render = async (
  value: MaterialValue,
  format: 'markdown' | 'docx' = 'markdown'
) =>
  renderExport(
    flattenStudyBlocks(value, labels),
    format,
    labels,
    { asset_mock_cell_diagram: image.data, asset_model_glycine: image.data },
    'https://capy.test/materials/note',
    async () => image
  );

describe('readable note exports', () => {
  it('preserves code and sample spacing without exporting hidden cases', async () => {
    const question = exampleQuestion('code', {
      hidden: [{ expected: 'private-output', input: 'private-input' }],
      language: 'python',
      samples: [{ expected: 'a + b', input: '  a\n  b' }],
      starter: 'def solve(input):\n    pass',
      type: 'coding',
    });
    const { content } = await render([quizNode({ questions: [question] })]);
    expect(content).toContain('def solve(input):\n    pass');
    expect(content).toContain('  a\n  b');
    expect(content).toContain('a + b');
    expect(content).not.toContain('private-');
  });
  it('places native Word TOCs at each outline and keeps real headings separate from answer labels', async () => {
    const value = [
      element('toc', [{ text: '' }]),
      element('h1', [{ text: 'A & B' }]),
      element('h6', [{ text: '重复标题' }]),
      element('h6', [{ text: '重复标题' }]),
      paragraph('Worked solution', { exportBold: true }),
      element('p', [element('a', [{ text: 'Jump' }], { url: '#a--b' })]),
      element('toc', [{ text: '' }]),
    ];
    const word = await render(value, 'docx');
    expect(word.content).toContain('id="_CapyToc1"');
    expect(word.content).toContain('id="_CapyToc2"');
    expect(word.content).toContain('id="_CapyKeepNext1"');
    expect(word.content).toContain('href="#_CapyHeading1"');
    expect(word.toc).toEqual([
      { anchor: '_CapyHeading1', level: 1, text: 'A & B' },
      { anchor: '_CapyHeading2', level: 6, text: '重复标题' },
      { anchor: '_CapyHeading3', level: 6, text: '重复标题' },
    ]);
    const markdown = await render(value);
    expect(markdown.content).toContain('[A & B](<#a--b>)');
    expect(markdown.content).toContain('[重复标题](<#重复标题-1>)');
    expect(markdown.content).not.toContain('_Capy');
  });
  it('exports every feature-matrix block and keeps study answers after the questions', async () => {
    const fixture = bioNotes.find(
      (note) => note.id === 'mat_note_bio_feature_matrix'
    )!;
    const value = fixture.value.map((node) =>
      node.type === 'material_ref'
        ? embeddedSeeds.find((seed) => seed.id === node.materialId)!.block
        : node
    );
    const { content } = await render(value);
    expect(content).toContain('https://www.youtube.com/watch?v=URUJD5NEXC8');
    expect(content).toContain('Animal cell: nucleus, mitochondria');
    expect(content).toContain('Glycine');
    expect(content).toContain('```mermaid');
    expect(content).toContain('Quiz answer key');
    expect(content.indexOf('Quiz answer key')).toBeGreaterThan(
      content.indexOf('Question 4')
    );
    expect(content).toContain('Card 2');
    expect(content).toContain('Back:');
    expect(content).not.toMatch(CUSTOM_SYNTAX);
    expect((await render(value, 'docx')).content).toContain('<hr/>');
  });

  it('prints a group at part level with its parts as (i), (ii), and names them in the key', async () => {
    const base = exampleQuestion('grouped');
    const part = base.parts[0];
    const { content } = await render([
      quizNode({
        questions: [
          {
            ...base,
            groups: [
              {
                blocks: [{ text: 'Fig. 3.2 shows clotting.', type: 'text' }],
                id: 'g',
              },
            ],
            parts: [
              { ...part, id: 'a' },
              { ...part, group: 'g', id: 'b1' },
              { ...part, group: 'g', id: 'b2' },
            ],
          },
        ],
      }),
    ]);
    expect(content).toContain('(b)');
    expect(content).toContain('Fig. 3.2 shows clotting.');
    expect(content).toContain(`(i) ${labels.marks}: 1`);
    expect(content).toContain(`(ii) ${labels.marks}: 1`);
    expect(content).toContain(`1 (b)(i). ${labels.answer}`);
    expect(content).toContain(`1 (b)(ii). ${labels.answer}`);
    expect(content).toContain(`1 (a). ${labels.answer}`);
  });

  it('keeps question text bold, italic and underline markers as marks', async () => {
    const base = exampleQuestion('marked');
    const { content } = await render([
      quizNode({
        questions: [
          {
            ...base,
            stem: [
              {
                text: 'Name the **largest** *human* __organ__, 2 * 3 * 4.',
                type: 'text',
              },
            ],
          },
        ],
      }),
    ]);
    expect(content).toContain(
      'Name the **largest** *human* <u>organ</u>, 2 \\* 3 \\* 4.'
    );
  });

  it('retains all seven answer types, multiple parts, distractors, units, sample answers and rich solutions', async () => {
    const questions = exampleAnswers.map((answer, i) =>
      exampleQuestion(String(i), answer)
    );
    questions[0].parts.push({
      ...exampleQuestion('extra', {
        accepted: ['12', '12.0'],
        type: 'short',
        unit: 'm/s',
      }).parts[0],
      solution: [
        {
          header: true,
          rows: [
            ['Time', 'Speed'],
            ['1 s', '12 m/s'],
          ],
          type: 'table',
        },
      ],
    });
    questions[6].parts[0].answer = {
      accepted: ['Surface area'],
      type: 'open',
    };
    const { content } = await render([
      quizNode({ questions }),
      flashcardsNode([
        { back: 'The square of x.', front: 'What is $x^2$?', id: 'card' },
      ]),
    ]);
    for (const expected of [
      'Unused choice',
      'Nucleus → Stores DNA',
      'Ribosome',
      '12 m/s',
      '12.0 m/s',
      'Surface area',
      '| Time | Speed |',
      '$x^2$',
      'The square of x.',
    ])
      expect(content).toContain(expected);
  });

  it('preserves table data and escapes code, links and literal Markdown punctuation', async () => {
    const value = [
      paragraph('A | B * literal'),
      element('code_block', [element('code_line', [{ text: '```inside' }])], {
        lang: 'txt',
      }),
      element('table', [
        element('tr', [element('th', [paragraph('A | B')])]),
        element('tr', [element('td', [paragraph('one\ntwo')])]),
        element('tr', [
          element('td', [element('p', [{ code: true, text: 'echo a | wc' }])]),
          element('td', [paragraph('Count output')]),
        ]),
      ]),
    ];
    const { content } = await render(value);
    expect(content).toContain('A \\| B \\* literal');
    expect(content).toContain('````txt\n```inside\n````');
    expect(content).toContain('| A \\| B |');
    expect(content).toContain('one<br/>two');
    expect(content).toContain('` echo a \\| wc ` | Count output');
    const nested = await render([
      paragraph('Parent', {
        indent: 1,
        listStart: 100,
        listStyleType: 'decimal',
      }),
      paragraph('Child\ncontinued', { indent: 2, listStyleType: 'decimal' }),
      paragraph('Next parent', { indent: 1, listStyleType: 'decimal' }),
    ]);
    expect(nested.content).toContain(
      '100. Parent\n\n     1. Child<br/>continued\n\n101. Next parent'
    );
    await expect(
      render([
        paragraph('before'),
        element('p', [
          element('a', [{ text: 'unsafe' }], { url: 'javascript:alert(1)' }),
        ]),
      ])
    ).rejects.toThrow('protocol');
  });

  it('escapes text that reads as a list marker so Import returns it unchanged', async () => {
    const texts = ['1. n', '2) m', '- dash', '+ plus'];
    const { content } = await render(texts.map((text) => paragraph(text)));
    expect(content).toContain('1\\. n');
    expect(
      markdownToDocument(String(content)).value.map((node) =>
        (node.children as { text: string }[]).map((leaf) => leaf.text).join('')
      )
    ).toEqual(texts);
  });

  it('renders static DOCX HTML with void dividers, blue callouts and video previews', async () => {
    const { content } = await render(
      [
        element('hr', [{ text: '' }]),
        element('blockquote', [paragraph('Quote')]),
        element('callout', [paragraph('Information')], { variant: 'info' }),
        element('video', [{ text: '' }], {
          provider: 'youtube',
          videoId: 'URUJD5NEXC8',
        }),
      ],
      'docx'
    );
    expect(content).not.toContain('Playback requires');
    expect(content).toContain('<hr/>');
    expect(content).toContain('background-color:#eff6ff');
    expect(content).toContain('border-left:3px solid #3b82f6');
    expect(content).toContain('alt="capy-video:URUJD5NEXC8"');
    expect(content).toContain('youtube.com/watch?v=URUJD5NEXC8');
  });

  it('links an interactive block back to the note without running or drawing it', async () => {
    const draw = vi.fn(async () => image);
    const value = [htmlEmbedNode('<script>alert(1)</script>', 'Tangent', 'e1')];
    const noteUrl = 'https://capy.test/workspaces/w?material=n&mode=view';
    const [markdown, word] = await Promise.all(
      (['markdown', 'docx'] as const).map((format) =>
        renderExport(value, format, labels, {}, noteUrl, draw)
      )
    );
    expect(markdown.content).toBe(
      `[Interactive snippet](<${noteUrl}&block=e1>)\n\n`
    );
    expect(word.content).toBe(
      `<p><a href="${noteUrl.replace('&', '&amp;')}&amp;block=e1">Interactive snippet</a></p>`
    );
    expect(draw).not.toHaveBeenCalled();
  });

  it('links a film back to its block in the note', async () => {
    const noteUrl = 'https://capy.test/workspaces/w?material=n';
    const film = {
      children: [{ text: '' }],
      fileId: 'f1',
      id: 'b1',
      type: 'film',
    };
    const result = await renderExport(
      [film],
      'markdown',
      labels,
      {},
      noteUrl,
      async () => image
    );
    expect(result.content).toBe(`[Film](<${noteUrl}&block=b1>)\n\n`);
  });

  it("writes an audio clip's caption after its link, as an image's", async () => {
    const clip = (fields: Record<string, unknown>) => ({
      assetId: 'asset_mock_cell_diagram',
      children: [{ text: '' }],
      type: 'audio',
      ...fields,
    });
    const exported = async (
      node: ReturnType<typeof clip>,
      format: 'markdown' | 'docx'
    ) =>
      (
        await renderExport(
          [node],
          format,
          labels,
          { asset_mock_cell_diagram: image.data },
          'https://capy.test/materials/note',
          async () => image
        )
      ).content;
    const captioned = clip({
      caption: [{ text: 'A short test tone' }],
      name: 'tone.wav',
    });
    expect(await exported(captioned, 'docx')).toContain(
      'tone.wav</a></p><p>A short test tone</p>'
    );
    expect(await exported(captioned, 'markdown')).toBe(
      '[tone.wav](<assets/1-tone.wav>)\n\nA short test tone\n\n'
    );
    // With no name the caption is the link's text, written once.
    expect(
      await exported(clip({ caption: [{ text: 'Tone' }] }), 'markdown')
    ).toBe('[Tone](<assets/1-Tone>)\n\n');
  });

  it('writes a formula in a list inside its item, so Import reads it back in the list', async () => {
    const item = (text: string, listStart: number) => ({
      children: [{ text }],
      indent: 1,
      listStart,
      listStyleType: 'decimal',
      type: 'p',
    });
    const formula = (tex: string) => ({
      children: [{ text: '' }],
      indent: 1,
      texExpression: tex,
      type: 'equation',
    });
    const value = [
      item('a', 1),
      formula('y'),
      item('', 2),
      formula('x'),
      item('b', 3),
    ] as MaterialValue;
    const { content } = await render(value);
    expect(content).toBe(
      '1. a\n\n   $$\n   y\n   $$\n\n2.\n   $$\n   x\n   $$\n\n3. b\n\n'
    );
    const read = markdownToDocument(String(content)).value;
    expect(read.slice(2).map(({ id: _, ...node }) => node)).toEqual(
      value.slice(2)
    );
    expect(read[1]).toMatchObject({ texExpression: 'y', type: 'equation' });
  });

  it('keeps a formula after an item’s text in the list on every download and Import', async () => {
    const value = [
      {
        children: [{ text: 'Step' }],
        indent: 1,
        listStart: 1,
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
        children: [{ text: 'Next' }],
        indent: 1,
        listStart: 2,
        listStyleType: 'decimal',
        type: 'p',
      },
    ] as MaterialValue;
    const once = markdownToDocument(
      String((await render(value)).content)
    ).value;
    const twice = markdownToDocument(
      String((await render(once)).content)
    ).value;
    for (const read of [once, twice])
      expect(read.map(({ id: _, ...node }) => node)).toMatchObject([
        { children: [{ text: 'Step' }], listStart: 1 },
        { indent: 2, texExpression: 'x', type: 'equation' },
        { children: [{ text: 'Next' }], listStart: 2 },
      ]);
  });

  it('keeps a formula after a nested list in its item on every download and Import', async () => {
    const value = [
      {
        children: [{ text: 'a' }],
        indent: 1,
        listStart: 1,
        listStyleType: 'decimal',
        type: 'p',
      },
      {
        children: [{ text: 'b' }],
        indent: 2,
        listStyleType: 'disc',
        type: 'p',
      },
      {
        children: [{ text: '' }],
        indent: 1,
        texExpression: 'x',
        type: 'equation',
      },
      {
        children: [{ text: 'c' }],
        indent: 1,
        listStart: 2,
        listStyleType: 'decimal',
        type: 'p',
      },
    ] as MaterialValue;
    const strip = (read: MaterialValue) =>
      read.map(({ id: _, ...node }) => node);
    const once = markdownToDocument(
      String((await render(value)).content)
    ).value;
    const twice = markdownToDocument(
      String((await render(once)).content)
    ).value;
    expect(strip(once)).toMatchObject([
      { children: [{ text: 'a' }], indent: 1 },
      { children: [{ text: 'b' }], indent: 2 },
      { indent: 2, texExpression: 'x', type: 'equation' },
      { children: [{ text: 'c' }], indent: 1, listStart: 2 },
    ]);
    expect(strip(twice)).toEqual(strip(once));
  });

  it('keeps a paragraph with no marker in the list on every download and Import', async () => {
    const value = [
      {
        children: [{ text: 'Solve' }],
        indent: 1,
        listStart: 1,
        listStyleType: 'decimal',
        type: 'p',
      },
      {
        children: [{ text: '' }],
        indent: 1,
        texExpression: 'x',
        type: 'equation',
      },
      { children: [{ text: 'for x' }], indent: 1, type: 'p' },
      {
        children: [{ text: 'C' }],
        indent: 1,
        listStart: 2,
        listStyleType: 'decimal',
        type: 'p',
      },
    ] as MaterialValue;
    const strip = (read: MaterialValue) =>
      read.map(({ id: _, ...node }) => node);
    const once = markdownToDocument(
      String((await render(value)).content)
    ).value;
    const twice = markdownToDocument(
      String((await render(once)).content)
    ).value;
    expect(strip(once)).toMatchObject([
      { children: [{ text: 'Solve' }], listStart: 1 },
      { indent: 2, texExpression: 'x', type: 'equation' },
      { children: [{ text: 'for x' }], indent: 2 },
      { children: [{ text: 'C' }], indent: 1, listStart: 2 },
    ]);
    expect(once[3]).not.toHaveProperty('listRestartPolite');
    expect(strip(twice)).toEqual(strip(once));
  });

  it('draws a graph from its elements, the one place it becomes a picture', async () => {
    const draw = vi.fn(async () => image);
    const block = {
      board: { axis: true, bbox: [-5, 5, 5, -5], grid: true },
      description: 'A line',
      elements: [{ id: 'f', latex: 'y=x', type: 'expression' }],
      height: 300,
      type: 'graph',
      width: 400,
    };
    const markdown = await renderExport(
      [element('graph', [{ text: '' }], { block })],
      'markdown',
      labels,
      {},
      'https://capy.test/materials/note',
      draw
    );
    expect(draw).toHaveBeenCalledWith({ block, type: 'graph' });
    expect(markdown.content).toContain('![A line](assets/figure-1.png)');
  });

  // Epo 2026-10-23: a diagram that cannot be drawn (here the renderer
  // refuses it, as for a source error or a browser without the worker)
  // exports as its source in a code block instead of failing the export.
  it('writes a Mermaid diagram that cannot be drawn as its source in Word', async () => {
    const value = [mermaidNode('flowchart LR\n  A[<b> --> B', 'Flow', 'm1')];
    const word = await renderExport(
      value,
      'docx',
      labels,
      {},
      'https://capy.test/materials/note',
      () => Promise.reject(new Error('Syntax error on line 2'))
    );
    expect(word.content).toBe(
      '<p style="font-family:Consolas;background-color:#f5f4f2">flowchart LR<br/>  A[&lt;b&gt; --&gt; B</p><p>Flow</p>'
    );
  });

  it('exports a table view as a table of its first view', async () => {
    const value = [element('table_view', [{ text: '' }], { block: tracker() })];
    const markdown = await render(value);
    expect(markdown.content).toBe(
      [
        '**Revision tracker**',
        '',
        '| Topic | Status | Mark | Review on | Done |',
        '| --- | --- | --- | --- | --- |',
        '| Krebs cycle | Revising | 6 | 2026-11-10 | ☐ |',
        '| Glycolysis \\| ATP | Done |  |  | ☑ |',
        '',
        '',
      ].join('\n')
    );
    const word = await render(value, 'docx');
    expect(word.content).toContain('<p><b>Revision tracker</b></p><table');
    expect(word.content.match(/<th /g)).toHaveLength(5);
    expect(word.content).toContain('Glycolysis | ATP');
  });

  it('fails on unreadable study references and unsupported nodes instead of dropping them', async () => {
    await expect(
      render([element('material_ref', [{ text: '' }])])
    ).rejects.toThrow('unavailable');
    await expect(
      render([element('new_plugin', [{ text: 'content' }])])
    ).rejects.toThrow('new_plugin');
    const draw = vi.fn(async () => image);
    const value = [
      element('img', [{ text: '' }], { url: 'https://example.test/image.png' }),
      element('img', [{ text: '' }], { url: 'https://example.test/image.png' }),
    ];
    const result = await renderExport(
      value,
      'markdown',
      labels,
      {},
      'https://capy.test',
      draw
    );
    expect(draw).toHaveBeenCalledTimes(1);
    expect(Object.keys(result.files)).toEqual(['assets/figure-1.png']);
  });
});
