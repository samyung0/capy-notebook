import { describe, expect, it } from 'vitest';
import {
  customBlockCode,
  customBlockNode,
} from '@/features/notes/blocks/shared';
import { TABLE_VIEW_LIMITS } from '@/features/notes/tableView/model';
import { tracker } from '@/features/notes/tableView/testFixtures';
import { exampleQuestion } from '@/features/questions/questionFixtures';

import {
  createMaterialDocument,
  createMaterialDocumentWithMetrics,
  type FlashcardsElement,
  flashcardsElementToCards,
  flashcardsNode,
  HTML_EMBED_MAX_BYTES,
  htmlEmbedNode,
  isMaterialDocument,
  isMaterialRefElement,
  LIST_INDENT_MAX,
  type MaterialValue,
  MERMAID_SOURCE_MAX,
  materialRefNode,
  mermaidNode,
  normalizeMaterialValue,
  normalizeMaterialValueWithMetrics,
  parseMaterialDocument,
  parseMaterialDocumentWithMetrics,
  quizNode,
} from './document';

describe('Universal Plate material documents', () => {
  it('keeps figure data through the note JSON and Markdown fence boundaries', () => {
    const node = customBlockNode(
      'chart',
      JSON.stringify({
        kind: 'bar',
        labels: ['A'],
        series: [{ name: 'Total', values: [3] }],
        title: 'Counts',
        type: 'chart',
      })
    );
    const document = createMaterialDocument([node]);
    expect(parseMaterialDocument(JSON.stringify(document))).toEqual(document);
    expect(customBlockCode(node)).toContain('"values":[3]');
    expect(
      isMaterialDocument({
        schemaVersion: 1,
        value: [{ ...node, type: 'graph' }],
      })
    ).toBe(false);
  });
  it('reads a live figure merge repaired, while a write refuses it', () => {
    const merged = {
      block: {
        kind: 'bar',
        labels: ['A', 'B'],
        series: [{ name: 'Total', values: [3, 4, 5] }],
        title: 'Counts',
        type: 'chart',
      },
      children: [{ text: '' }],
      id: 'c1',
      type: 'chart',
    };
    const document = { schemaVersion: 1, value: [merged] };
    expect(parseMaterialDocument(JSON.stringify(document))?.value).toEqual([
      {
        ...merged,
        block: { ...merged.block, series: [{ name: 'Total', values: [3, 4] }] },
      },
    ]);
    expect(() => createMaterialDocument([merged] as never)).toThrow();
  });
  // Two people inserting at once may pass the 10 the editor stops at: up to
  // twice it reads (Epo 2026-11-22).
  it('caps interactive blocks at 64 KB of html and twice 10 per document', () => {
    const embeds = (count: number, html = '<p>x</p>') =>
      Array.from({ length: count }, (_, i) => htmlEmbedNode(html, '', `e${i}`));
    const doc = (value: MaterialValue) => ({ schemaVersion: 1, value });
    expect(isMaterialDocument(doc(embeds(11)))).toBe(true);
    expect(isMaterialDocument(doc(embeds(20)))).toBe(true);
    expect(isMaterialDocument(doc(embeds(21)))).toBe(false);
    expect(
      isMaterialDocument(doc(embeds(1, 'é'.repeat(HTML_EMBED_MAX_BYTES / 2))))
    ).toBe(true);
    expect(
      isMaterialDocument(
        doc(embeds(1, 'é'.repeat(HTML_EMBED_MAX_BYTES / 2 + 1)))
      )
    ).toBe(false);
  });
  // Epo 2026-10-18: as Go and the collaboration server refuse a deeper one.
  it('caps a block indent at LIST_INDENT_MAX', () => {
    const item = (indent: number): MaterialValue => [
      {
        children: [{ text: 'deep' }],
        id: 'l1',
        indent,
        listStyleType: 'disc',
        type: 'p',
      },
    ];
    expect(() => createMaterialDocument(item(LIST_INDENT_MAX))).not.toThrow();
    expect(() => createMaterialDocument(item(LIST_INDENT_MAX + 1))).toThrow();
  });

  it('rejects shared part IDs across different quiz blocks', () => {
    const first = exampleQuestion('one');
    const second = exampleQuestion('two');
    second.parts[0].id = first.parts[0].id;
    expect(
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          quizNode({ questions: [first] }),
          quizNode({ questions: [second] }),
        ],
      })
    ).toBe(false);
  });
  it('adds stable ids to every element while preserving existing ids', () => {
    const value = normalizeMaterialValue([
      {
        children: [{ children: [{ text: 'Annotatable child' }], type: 'p' }],
        id: 'existing',
        type: 'blockquote',
      },
    ]);

    expect(value[0].id).toBe('existing');
    expect(value[0].children[0]).toMatchObject({
      id: expect.any(String),
      type: 'p',
    });
  });

  it('repairs duplicate top-level ids at the persistence boundary', () => {
    const value = normalizeMaterialValue([
      { children: [{ text: 'One' }], id: 'duplicate', type: 'p' },
      { children: [{ text: 'Two' }], id: 'duplicate', type: 'p' },
    ]);

    expect(value[0].id).toBe('duplicate');
    expect(value[1].id).not.toBe('duplicate');
    expect(value[1].id).toEqual(expect.any(String));
  });

  it('strips runtime comment decorations but preserves ordinary marks', () => {
    const document = createMaterialDocument([
      {
        children: [
          {
            bold: true,
            comment: true,
            comment_discussion: true,
            text: 'Annotated',
          },
        ],
        type: 'p',
      },
    ]);

    expect(document.value[0].children[0]).toEqual({
      bold: true,
      text: 'Annotated',
    });
  });

  it('round-trips a versioned Plate document', () => {
    const document = createMaterialDocument([
      { children: [{ bold: true, text: 'Hello' }], type: 'p' },
    ]);

    expect(isMaterialDocument(document)).toBe(true);
    expect(parseMaterialDocument(JSON.stringify(document))).toEqual(document);
  });

  it('collects normalized node count and depth without a second metrics walk', () => {
    const result = createMaterialDocumentWithMetrics([
      {
        children: [{ children: [{ text: 'Nested' }], type: 'p' }],
        type: 'blockquote',
      },
    ]);

    expect(result.metrics).toEqual({ maxDepth: 2, nodeCount: 3 });
    expect(result.document.value[0].id).toEqual(expect.any(String));
    expect(createMaterialDocument(result.document.value)).toEqual(
      result.document
    );
    expect(parseMaterialDocument(result.document)).toEqual(result.document);
  });

  it('normalized values never alias the input nodes', () => {
    const source = [
      {
        children: [
          { children: [{ text: 'const answer = 42;' }], type: 'code_line' },
        ],
        type: 'code_block',
      },
    ];

    const result = normalizeMaterialValueWithMetrics(source as never);

    expect(result.metrics).toEqual({ maxDepth: 2, nodeCount: 3 });
    expect(result.value[0]).not.toBe(source[0]);
    expect(result.value[0].children[0]).not.toBe(source[0].children[0]);
    expect(result.value[0].children[0]).toMatchObject({
      id: expect.any(String),
      type: 'code_line',
    });
  });

  it('returns metrics when parsing a persisted document', () => {
    const source = createMaterialDocument([
      { children: [{ text: 'Persisted' }], type: 'p' },
    ]);

    const parsed = parseMaterialDocumentWithMetrics(source);

    expect(parsed?.document).toEqual(source);
    expect(parsed?.metrics).toEqual({ maxDepth: 1, nodeCount: 2 });
  });

  it('validates deeply nested documents in linear time', () => {
    // Regression: validation used to recurse into children from both
    // isElementNode and isMaterialNode, doubling the work per nesting level
    // (~2^depth). At this depth the old validator would effectively hang.
    let node = { children: [{ text: 'leaf' }], type: 'p' } as never;
    for (let depth = 0; depth < 40; depth += 1) {
      node = { children: [node], type: 'blockquote' } as never;
    }

    const start = performance.now();
    expect(isMaterialDocument({ schemaVersion: 1, value: [node] })).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it('rejects media URLs and requires a persistent asset id', () => {
    const document = {
      schemaVersion: 1,
      value: [
        {
          assetId: 'asset-1',
          children: [{ text: '' }],
          id: 'image-1',
          type: 'img',
          url: 'https://signed.example/temporary',
        },
      ],
    };

    expect(isMaterialDocument(document)).toBe(false);
    expect(
      isMaterialDocument({
        ...document,
        value: [{ ...document.value[0], url: undefined }],
      })
    ).toBe(true);
  });

  // As the Node and Go validators: an imported document with any other
  // width fails here instead of getting the note's room refused.
  it('takes only the resize width on resizable blocks', () => {
    const leaf = [{ text: '' }];
    const blocks = [
      {
        children: leaf,
        fileId: 'f_a',
        hideControls: true,
        id: 'b',
        transparent: false,
        type: 'film',
      },
      { assetId: 'asset', children: leaf, id: 'b', type: 'img' },
      {
        children: leaf,
        id: 'b',
        provider: 'youtube',
        type: 'video',
        videoId: 'dQw4w9WgXcQ',
      },
      {
        children: [{ children: leaf, type: 'mermaid_caption' }],
        id: 'b',
        source: 'flowchart LR',
        type: 'mermaid',
      },
    ];
    const valid = (block: object, width: unknown) =>
      isMaterialDocument({ schemaVersion: 1, value: [{ ...block, width }] });
    for (const block of blocks) {
      for (const width of [undefined, '20%', '55%', '100%'])
        expect(valid(block, width)).toBe(true);
      for (const width of [
        '19%',
        '101%',
        50,
        '50px',
        '50.5%',
        '050%',
        '1e99%',
        1e99,
        null,
      ])
        expect(valid(block, width)).toBe(false);
    }
    // Plate's chart and graph nodes use the same rule.
    const chart = customBlockNode(
      'chart',
      JSON.stringify({
        kind: 'bar',
        labels: ['A'],
        series: [{ name: 'Total', values: [3] }],
        title: 'Counts',
        type: 'chart',
      })
    );
    expect(valid(chart, '40%')).toBe(true);
    expect(valid(chart, 300)).toBe(false);
  });

  // As Go and the collaboration server: a column takes the widths the editor
  // writes (its presets, and Plate's normalizer's floats) and nothing else.
  it('takes only the widths the editor writes on columns (security)', () => {
    const valid = (width: unknown) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          {
            children: [
              {
                children: [{ children: [{ text: 'a' }], type: 'p' }],
                type: 'column',
                width,
              },
              {
                children: [{ children: [{ text: 'b' }], type: 'p' }],
                type: 'column',
              },
            ],
            type: 'column_group',
          },
        ],
      });
    for (const width of [
      undefined,
      '50%',
      '33.333%',
      '33.334%',
      '66.667%',
      '49.9995%',
      '33.333333333333336%',
      '100%',
      '0.5%',
    ])
      expect(valid(width), String(width)).toBe(true);
    for (const width of [
      '0%',
      '101%',
      '100.5%',
      '050%',
      '50.0%',
      '50.%',
      '.5%',
      '5e1%',
      '-5%',
      '50',
      '50px',
      ' 50%',
      '50%;color:red',
      50,
      null,
    ])
      expect(valid(width), String(width)).toBe(false);
  });

  // As Go and the collaboration server: a table's column sizes and left
  // margin are what Plate's table resizing writes, px as numbers of 0 or more.
  it('takes only the sizes Plate writes on tables (security)', () => {
    const valid = (sizes: object) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          {
            children: [
              {
                children: [
                  {
                    children: [{ children: [{ text: 'a' }], type: 'p' }],
                    type: 'td',
                  },
                ],
                type: 'tr',
              },
            ],
            id: 't',
            type: 'table',
            ...sizes,
          },
        ],
      });
    for (const sizes of [
      {},
      { colSizes: [120, 0, 48.5, null] },
      { colSizes: [] },
      { marginLeft: 0 },
      { marginLeft: 24 },
    ])
      expect(valid(sizes), JSON.stringify(sizes)).toBe(true);
    for (const sizes of [
      { colSizes: ['120'] },
      { colSizes: ['120px;color:red'] },
      { colSizes: [-1] },
      { colSizes: '120' },
      { colSizes: null },
      { marginLeft: '24px' },
      { marginLeft: -1 },
      { marginLeft: null },
    ])
      expect(valid(sizes), JSON.stringify(sizes)).toBe(false);
  });

  // As Go and the collaboration server: an indent is a number, which Plate
  // draws as a class and a margin.
  it('refuses an indent that is not a number (security)', () => {
    const valid = (indent: unknown) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [{ children: [{ text: 'a' }], indent, type: 'p' }],
      });
    for (const indent of [undefined, null, 1, 1.5, LIST_INDENT_MAX])
      expect(valid(indent), String(indent)).toBe(true);
    for (const indent of ['1', '1 fixed', true, LIST_INDENT_MAX + 1])
      expect(valid(indent), String(indent)).toBe(false);
  });

  // As Go and the collaboration server: the editor writes the marks Plate
  // draws as styles on text only, so an element carrying one is refused.
  it('refuses text marks on elements (security)', () => {
    const valid = (marks: object, leafMarks: object = {}) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          { children: [{ text: 'a', ...leafMarks }], type: 'p', ...marks },
        ],
      });
    const marks = {
      backgroundColor: '#fdebd0',
      color: '#c0392b',
      fontFamily: 'Georgia',
      fontSize: '20px',
    };
    expect(valid({}, marks)).toBe(true);
    for (const [key, value] of Object.entries(marks))
      expect(valid({ [key]: value }), key).toBe(false);
  });

  // As Go and the collaboration server (Epo Q380): a text mark or a list's
  // style holds any value a browser writes but no `;` or control character.
  it('refuses a `;` or control character in a text mark or list style (security)', () => {
    const leaf = (key: string, value: unknown) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [{ children: [{ [key]: value, text: 'a' }], type: 'p' }],
      });
    const list = (value: unknown) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          {
            children: [{ text: 'a' }],
            indent: 1,
            listStyleType: value,
            type: 'p',
          },
        ],
      });
    const browserValues = {
      backgroundColor: 'color-mix(in srgb, red 50%, blue)',
      color: 'var(--accent)',
      fontFamily: '"Times New Roman", serif',
      fontSize: '1.2em',
    };
    for (const [key, value] of Object.entries(browserValues)) {
      expect(leaf(key, value), key).toBe(true);
      expect(leaf(key, null), key).toBe(true);
      for (const bad of [
        `${value};x:y`,
        `${value}\u0000`,
        `${value}\n`,
        `${value}\u007f`,
        ['red'],
      ])
        expect(leaf(key, bad), `${key} ${JSON.stringify(bad)}`).toBe(false);
    }
    for (const value of ['decimal', 'lower-alpha', '"▪ "', null])
      expect(list(value), String(value)).toBe(true);
    for (const value of ['decimal;x:y', 'decimal\u001f', 'decimal\u007f', 3])
      expect(list(value), JSON.stringify(value)).toBe(false);
  });

  // As Go and the collaboration server (Epo 2026-10-22): a Mermaid source
  // counts UTF-16 units, an astral character two; two people typing at once
  // may pass MERMAID_SOURCE_MAX, up to twice it (Epo 2026-11-22).
  it('caps a Mermaid source at twice the catalog max', () => {
    const diagram = (source: string) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [mermaidNode(source, '', 'm1')],
      });
    expect(diagram('x'.repeat(MERMAID_SOURCE_MAX + 1))).toBe(true);
    const full = `${'x'.repeat(2 * MERMAID_SOURCE_MAX - 2)}😀`;
    expect(diagram(full)).toBe(true);
    expect(diagram(`${full}x`)).toBe(false);
  });

  // As Go and the collaboration server (Epo, 2026-10-10): no compatibility
  // path for the interactive block's old `title`, nor any other field.
  it('refuses unknown fields on interactive blocks and figures', () => {
    const embed = htmlEmbedNode('<p>hi</p>', 'Caption');
    const valid = (node: object) =>
      isMaterialDocument({ schemaVersion: 1, value: [node] });
    expect(valid(embed)).toBe(true);
    expect(valid({ ...embed, title: 'Old title' })).toBe(false);
    const chart = customBlockNode(
      'chart',
      JSON.stringify({
        kind: 'bar',
        labels: ['A'],
        series: [{ name: 'Total', values: [3] }],
        title: 'Counts',
        type: 'chart',
      })
    );
    expect(valid(chart)).toBe(true);
    expect(valid({ ...chart, caption: 'x' })).toBe(false);
  });

  // Figures and interactive blocks are top-level blocks only.
  it('refuses a nested figure or interactive block', () => {
    const embed = htmlEmbedNode('<p>hi</p>', undefined);
    const nested = (node: object) =>
      isMaterialDocument({
        schemaVersion: 1,
        value: [{ children: [node], id: 'q', type: 'blockquote' }],
      });
    expect(nested({ children: [{ text: 'x' }], type: 'p' })).toBe(true);
    expect(nested(embed)).toBe(false);
    const graph = customBlockNode(
      'chart',
      JSON.stringify({
        kind: 'bar',
        labels: ['A'],
        series: [{ name: 'Total', values: [3] }],
        title: 'Counts',
        type: 'chart',
      })
    );
    expect(nested(graph)).toBe(false);
  });

  it('accepts only validated YouTube video nodes', () => {
    const node = {
      children: [{ text: '' }],
      provider: 'youtube',
      type: 'video',
      videoId: 'dQw4w9WgXcQ',
    };
    expect(isMaterialDocument({ schemaVersion: 1, value: [node] })).toBe(true);
    expect(
      isMaterialDocument({
        schemaVersion: 1,
        value: [{ ...node, videoId: 'not-valid' }],
      })
    ).toBe(false);
  });

  it('rejects fill as a question type', () => {
    expect(
      isMaterialDocument({
        schemaVersion: 1,
        value: [
          {
            children: [
              {
                children: [{ children: [{ text: '?' }], type: 'quiz_prompt' }],
                id: 'q1',
                level: 'recall',
                questionType: 'fill',
                type: 'quiz_question',
              },
            ],
            id: 'quiz_1',
            type: 'quiz',
          },
        ],
      })
    ).toBe(false);
  });
});

// Epo 2026-12-18: each face holds at most one picture or film.
describe('flashcard visuals', () => {
  const cards = [
    {
      back: 'Answer',
      backFilm: { fileId: 'file_2' },
      front: 'Prompt',
      id: 'c1',
      image: { assetId: 'asset_1' },
    },
    {
      back: '',
      backImage: { assetId: 'asset_2' },
      film: { fileId: 'file_1' },
      front: '',
      id: 'c2',
    },
  ];

  it("keeps each face's picture or film through the stored document", () => {
    const stored = JSON.parse(
      JSON.stringify(createMaterialDocument([flashcardsNode(cards, 'set')]))
    );
    const read = parseMaterialDocument(stored);
    expect(
      flashcardsElementToCards(read?.value[0] as FlashcardsElement)
    ).toEqual(cards);
  });

  it('refuses two visuals on a face and a visual of another shape', () => {
    const [card] = flashcardsNode([cards[0]], 'set').children;
    for (const visual of [
      { film: { fileId: 'file_1' } },
      { backImage: { assetId: 'asset_2' } },
      { backFilm: { fileId: ' ' } },
      { image: { assetId: 'asset_1', fileId: 'file_1' } },
    ])
      expect(() =>
        createMaterialDocument([
          { ...flashcardsNode([], 'set'), children: [{ ...card, ...visual }] },
        ])
      ).toThrow();
  });
});

describe('embedded material references', () => {
  it('accepts a resolved or pending reference and rejects a malformed one', () => {
    const resolved = materialRefNode('mat_child', 'quiz');
    expect(isMaterialDocument(createMaterialDocument([resolved]))).toBe(true);
    const pending = materialRefNode('', 'flashcards', 'cards: []');
    expect(isMaterialDocument(createMaterialDocument([pending]))).toBe(true);
    expect(isMaterialRefElement(resolved)).toBe(true);
    for (const broken of [
      { ...resolved, materialId: '' },
      { ...resolved, refKind: 'note' },
      { ...resolved, children: [{ text: 'x' }] },
    ]) {
      expect(isMaterialDocument({ schemaVersion: 1, value: [broken] })).toBe(
        false
      );
    }
  });
});

describe('table views', () => {
  const tableView = (id: string, block: unknown = tracker()) => ({
    block,
    children: [{ text: '' }],
    id,
    type: 'table_view',
  });
  const views = (count: number) =>
    Array.from({ length: count }, (_, i) => tableView(`tv${i}`));

  it('writes and reads back up to twice the count, as merges may leave', () => {
    const document = createMaterialDocument(views(2 * TABLE_VIEW_LIMITS.count));
    expect(parseMaterialDocument(JSON.stringify(document))).toEqual(document);
  });

  it('refuses a broken block, content in the void and one too many', () => {
    const twoTitles = tracker();
    twoTitles.columns.push({ id: 'c_other', kind: 'title', name: 'Other' });
    expect(() => createMaterialDocument([tableView('a', twoTitles)])).toThrow();
    expect(() =>
      createMaterialDocument([
        { ...tableView('a'), children: [{ text: 'typed' }] },
      ])
    ).toThrow();
    expect(() =>
      createMaterialDocument(views(2 * TABLE_VIEW_LIMITS.count + 1))
    ).toThrow();
    // Top-level only, as every figure.
    expect(() =>
      createMaterialDocument([
        { children: [tableView('a')], id: 'q', type: 'blockquote' },
      ])
    ).toThrow();
  });

  it('reads what a merge leaves', () => {
    const merged = tracker();
    merged.rows[0].c_gone = 'left behind';
    merged.rows[0].c_review = 'soon';
    const stored = { schemaVersion: 1, value: [tableView('a', merged)] };
    expect(
      parseMaterialDocument(JSON.stringify(stored))?.value[0].block
    ).toEqual(merged);
  });
});
