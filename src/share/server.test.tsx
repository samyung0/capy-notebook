// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { AnonymousNote } from '@/api/types';
import { parseMaterialDocument } from '@/features/materials/document';
import { COLUMN_WIDTH, TABLE_CLASS } from '@/features/notes/tableView/display';
import { drawnColumns } from '@/features/notes/tableView/model';
import { tracker } from '@/features/notes/tableView/testFixtures';
import { MATERIAL_SCHEMA_VERSION } from '@/lib/const';
import everyBlock from '../../server/internal/materialdoc/testdata/every-block-note.json';
import { renderSharePage, renderSharePagePieces } from './server';

const TEMPLATE =
  '<html lang="en"><head><!--capy-share-head--></head><body><!--capy-share-body--></body></html>';
const text = (value: string) => ({ text: value });
const STATE = /id="share-state">(.*?)<\/script>/;
/** The host inside a fetching or navigating attribute (a meta description that
 * quotes the source as text is harmless). */
const EVIL_IN_ATTRIBUTE =
  /(?:style|src|srcset|href|poster|background)="[^"]*evil\.test/i;
const EVENT_HANDLER = /<[^>]*\son[a-z]+\s*=/i;
const GRAPH_BOX =
  /<canvas aria-label="A line" role="img" class="[^"]*" style="--graph-width:400px;aspect-ratio:400 \/ 300"><\/canvas>/;
const JSON_LD = /<script type="application\/ld\+json">(.*?)<\/script>/;
const IMAGE_PRELOAD = /<link rel="preload" as="image"[^>]*\/>/g;
const REACT_ID = /_(?:s\d+-)?R_[0-9a-z]+_/g;
const STICKY_CELL = /<td class="[^"]*sticky left-0/;

const note: AnonymousNote = {
  author: { name: 'Mia' },
  content: {
    schemaVersion: MATERIAL_SCHEMA_VERSION,
    value: [
      { children: [text('Cells')], id: 'h', type: 'h1' },
      {
        children: [
          text('Energy '),
          {
            children: [text('')],
            id: 'ie',
            texExpression: 'E=mc^2',
            type: 'inline_equation',
          },
          text(''),
        ],
        id: 'p',
        type: 'p',
      },
      {
        children: [text('')],
        id: 'eq',
        texExpression: '\\frac{a}{b}',
        type: 'equation',
      },
      {
        children: [text('')],
        id: 'v',
        provider: 'youtube',
        type: 'video',
        videoId: 'dQw4w9WgXcQ',
      },
      {
        children: [text('')],
        fileId: 'f_shared',
        id: 'film',
        transparent: true,
        type: 'film',
        width: '75%',
      },
      { assetId: 'asset_1', children: [text('')], id: 'img', type: 'img' },
      {
        children: [text('')],
        id: 'ref',
        materialId: 'mat_set',
        refKind: 'flashcards',
        type: 'material_ref',
      },
      {
        block: {
          board: { axis: true, bbox: [-5, 5, 5, -5], grid: true },
          description: 'A line',
          elements: [],
          height: 300,
          type: 'graph',
          width: 400,
        },
        children: [text('')],
        id: 'graph',
        type: 'graph',
      },
      {
        caption: 'Osmosis',
        children: [text('')],
        html: '<p>hi</p>',
        id: 'html',
        type: 'html_embed',
      },
    ],
  },
  embeds: [
    {
      cards: [{ back: 'Powerhouse', front: 'Mitochondria', id: 'c1' }],
      id: 'mat_set',
      kind: 'flashcards',
    },
  ],
  id: 'mat_note',
  name: 'Cells',
  privacy: 'public',
  updatedAt: '2026-10-04T10:00:00Z',
} as unknown as AnonymousNote;

describe('renderSharePage', () => {
  const html = renderSharePage({
    canonical: 'https://app.capynotebook.com/share/notes/mat_note.sig',
    page: { kind: 'notes', note, token: 'mat_note.sig' },
    template: TEMPLATE,
  });

  it('renders a note to HTML with math as static markup and its stylesheet', () => {
    expect(html).toContain(
      '<title>Cells – Study Notes | Capy Notebook</title>'
    );
    // The first heading repeats the title, so only the page title remains.
    expect(html.match(/>Cells</g)).toHaveLength(1);
    expect(html).toContain('class="ML__latex"');
    expect(html).toContain('href="/mathlive/mathlive-static.css"');
  });

  it('uses the saved note font in the shared title and body before scripts load', () => {
    for (const font of ['system', 'fustat', 'gsf'] as const) {
      const page = renderSharePage({
        canonical: 'https://app.example.test/share/notes/mat_note.sig',
        page: {
          kind: 'notes',
          note: { ...note, noteFont: font },
          token: 'mat_note.sig',
        },
        template: TEMPLATE,
      });
      expect(page).toContain(`data-note-font="${font}"`);
      expect(page).toContain(`class="font-note-${font}">Cells</span>`);
    }
    expect(html).toContain('data-note-font="gsf"');
  });

  it('reserves the saved film width and the playback bar unless hidden', () => {
    const film = (hideControls: boolean) =>
      renderSharePage({
        canonical: 'https://app.example.test/share/notes/mat_note.sig',
        page: {
          kind: 'notes',
          note: {
            ...note,
            content: {
              schemaVersion: MATERIAL_SCHEMA_VERSION,
              value: [
                {
                  children: [text('')],
                  fileId: 'f_shared',
                  hideControls,
                  id: 'film',
                  type: 'film',
                  width: '50%',
                },
              ],
            },
          },
          token: 'mat_note.sig',
        },
        template: TEMPLATE,
      });
    const visible = film(false);
    expect(visible).toContain('width:50%');
    expect(visible).toContain('min-width:min(100%, 288px)');
    expect(visible).toContain('aspect-video');
    expect(visible).toContain('h-13.5');
    expect(visible).toContain('@max-[230px]/film:h-22');
    expect(film(true)).not.toContain('h-13.5');
  });

  it('leaves video players, images and embeds to the browser', () => {
    // The poster only: YouTube's player loads when clicked.
    expect(html).toContain('data-youtube-play="dQw4w9WgXcQ"');
    expect(html).not.toContain('<iframe');
    expect(html).toContain('src="/p/notes/mat_note.sig/assets/asset_1"');
    expect(html).toContain('data-island="media"');
    expect(html).toContain('data-island="film"');
    expect(html).toContain('data-film-id="f_shared"');
    // Embeds render on the server too, then hydrate from the state.
    expect(html).toContain('data-island="embed"');
    expect(html).toContain('Mitochondria');
    // Charts and graphs hydrate for their double-click preview.
    expect(html).toContain('data-island="figure"');
    expect(html).toContain('data-island="html"');
    // Visitors don't get an interactive block's View source.
    expect(html).not.toContain('View source');
  });

  it('holds a graph at its size for the browser to draw into', () => {
    expect(html).toMatch(GRAPH_BOX);
  });

  it('uses the author description and visible tag names for previews', () => {
    const page = renderSharePage({
      canonical: 'https://app.capynotebook.com/share/notes/mat_note.sig',
      page: {
        kind: 'notes',
        note: {
          ...note,
          description: 'How cells store & release energy.',
          tags: ['Biology', 'ATP'],
        },
        token: 'mat_note.sig',
      },
      template: TEMPLATE,
    });
    expect(page).toContain(
      'property="og:description" content="How cells store &amp; release energy."'
    );
    expect(page).toContain('>How cells store &amp; release energy.</p>');
    expect(page.replaceAll('<!-- -->', '')).toContain('# Biology');
    expect(JSON.parse(page.match(JSON_LD)?.[1] ?? 'null').keywords).toEqual([
      'Biology',
      'ATP',
    ]);
  });

  it('describes the note for search and link previews, without an image', () => {
    expect(html).toContain('<meta name="description" content="Energy');
    expect(html).toContain('<meta name="robots" content="index, follow">');
    expect(html).toContain(
      '<meta property="article:modified_time" content="2026-10-04T10:00:00Z">'
    );
    expect(html).toContain('<meta name="twitter:card" content="summary">');
    expect(html).not.toContain('og:image');
    const jsonLd = JSON.parse(html.match(JSON_LD)?.[1] ?? 'null');
    expect(jsonLd).toMatchObject({
      '@type': 'Article',
      author: { name: 'Mia' },
      dateModified: '2026-10-04T10:00:00Z',
      name: 'Cells',
    });
  });

  // Security regression: a shared note's formula is rendered with no event
  // handler and no paint/background fetch (inertTex draws the HTML commands as
  // text; the tripwire is the backstop).
  const formulaPage = (texExpression: string) =>
    renderSharePage({
      canonical: 'https://app.example.test/share/notes/mat_note.sig',
      page: {
        kind: 'notes',
        note: {
          ...note,
          content: {
            schemaVersion: MATERIAL_SCHEMA_VERSION,
            value: [
              {
                children: [text('')],
                id: 'eq',
                texExpression,
                type: 'equation',
              },
            ],
          },
        } as AnonymousNote,
        token: 'mat_note.sig',
      },
      template: TEMPLATE,
    });

  it('renders a formula with no handler or fetch', () => {
    const page = formulaPage(
      '\\htmlStyle{background:url(https://evil.test/a)}{x}'
    );
    expect(page).toContain('class="ML__latex"');
    // The command's URL never reaches an attribute value or an event handler;
    // it draws as plain text, and the page's own CSS keeps its `url(`.
    expect(page).not.toMatch(EVIL_IN_ATTRIBUTE);
    expect(page).not.toMatch(EVENT_HANDLER);
  });

  it('hands the browser only what its islands need', () => {
    const state = JSON.parse(html.match(STATE)?.[1] ?? 'null');
    expect(state).toEqual({
      embeds: note.embeds,
      kind: 'notes',
      token: 'mat_note.sig',
    });
  });
});

describe('a streamed note', () => {
  const everyBlockNote = {
    ...note,
    // Parsed once, as stored notes are: an element without an id would get
    // a new random one in every render.
    content: parseMaterialDocument(everyBlock),
    name: 'Every block',
  } as unknown as AnonymousNote;
  const render = (sliceBytes: { first: number; rest: number }) =>
    renderSharePagePieces({
      canonical: 'https://app.example.test/share/notes/mat_note.sig',
      page: { kind: 'notes', note: everyBlockNote, token: 'mat_note.sig' },
      sliceBytes,
      template: TEMPLATE,
    });

  it('is the same page whether its blocks render at once or one by one', () => {
    const whole = render({
      first: Number.POSITIVE_INFINITY,
      rest: Number.POSITIVE_INFINITY,
    });
    expect(whole.rest).toHaveLength(0);
    const pieces = render({ first: 1, rest: 1 });
    expect(pieces.rest.length).toBeGreaterThan(20);
    const joined =
      pieces.first + pieces.rest.map((piece) => piece()).join('') + pieces.last;
    // React hoists a preload for each image to the top of the page; a
    // streamed page has them only for the blocks it sends first, so later
    // images do not compete with the first screen. Each slice's React ids
    // carry its own prefix.
    const comparable = (html: string) =>
      html.replaceAll(IMAGE_PRELOAD, '').replaceAll(REACT_ID, '_ID_');
    expect(comparable(joined)).toBe(comparable(whole.first));
    for (let level = 1; level <= 6; level++) {
      expect(joined).toContain(`href="#section-${level}"`);
      expect(joined).toMatch(
        new RegExp(`<h${level} [^>]*id="section-${level}"`)
      );
    }
    expect(joined).toContain(
      'src="/p/notes/mat_note.sig/assets/asset_every_block_audio"'
    );
    const ids = [...joined.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('a shared table view', () => {
  const block = tracker();
  // The Kanban view first: a static page still draws a table.
  block.views.reverse();
  const html = renderSharePage({
    canonical: 'https://app.example.test/share/notes/mat_note.sig',
    page: {
      kind: 'notes',
      note: {
        ...note,
        content: {
          schemaVersion: MATERIAL_SCHEMA_VERSION,
          value: [
            { block, children: [text('')], id: 'tv', type: 'table_view' },
          ],
        },
      },
      token: 'mat_note.sig',
    },
    template: TEMPLATE,
  });
  const cells = (row: string) =>
    Array.from(row.matchAll(/<t[dh][^>]*>(.*?)<\/t[dh]>/g), ([, cell]) =>
      cell.replace(/<[^>]+>/g, '')
    );

  it('renders its first view as a table in the Worker', () => {
    expect(html).toContain('Revision tracker');
    const rows = Array.from(html.matchAll(/<tr>(.*?)<\/tr>/g), ([, row]) =>
      cells(row)
    );
    expect(rows).toEqual([
      // The end column fills the rest of the row.
      ['Topic', 'Status', 'Mark', 'Review on', 'Done', ''],
      ['Krebs cycle', 'Revising', '6', '10 Nov', '', ''],
      ['Glycolysis | ATP', 'Done', '', '', '', ''],
    ]);
    // Chips in their colour, boxes drawn, the title column kept in view.
    expect(html).toContain('bg-[#fbefe2]');
    expect(html).toContain('aria-label="Checked"');
    expect(html).toContain('aria-label="Not checked"');
    expect(html).toMatch(STICKY_CELL);
  });

  it('lays its columns out as the editor does', () => {
    // display.ts widths, phone and wide, in the drawn column order.
    const widths = Array.from(
      html.matchAll(/<col [^>]*style="--w-phone:(\d+)px;--w-wide:(\d+)px"/g),
      ([, phone, wide]) => [Number(phone), Number(wide)]
    );
    expect(widths).toEqual(
      drawnColumns(block).map(({ kind }) => [...COLUMN_WIDTH[kind]])
    );
    expect(html).toContain(TABLE_CLASS);
  });
});
