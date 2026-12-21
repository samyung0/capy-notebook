import { ImageStoreExtension } from '@blocksuite/affine/blocks/image/store';
import { NoteStoreExtension } from '@blocksuite/affine/blocks/note/store';
import { ParagraphStoreExtension } from '@blocksuite/affine/blocks/paragraph/store';
import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { Container } from '@blocksuite/affine/global/di';
import { InlinePresetStoreExtension } from '@blocksuite/affine/inlines/preset/store';
import { HtmlAdapter } from '@blocksuite/affine/shared/adapters';
import {
  type BlockStdScope,
  ClipboardAdapterConfigExtension,
} from '@blocksuite/affine/std';
import type { SliceSnapshot } from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  BoardClipboard,
  boardFormulaHtml,
  formulaDelta,
} from './boardMathPaste';

const stores = new StoreExtensionManager([
  ImageStoreExtension,
  InlinePresetStoreExtension,
  NoteStoreExtension,
  ParagraphStoreExtension,
  RootStoreExtension,
]);

const BODY = /<body[\s>]/i;
const HTML = /<html[\s>]/i;

beforeAll(() => {
  const { window } = parseHTML('<html><body></body></html>');
  for (const key of ['Node', 'Element'] as const)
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
  vi.stubGlobal(
    'ClipboardEvent',
    class {
      clipboardData: DataTransfer | null;
      constructor(_: string, init: ClipboardEventInit) {
        this.clipboardData = init.clipboardData ?? null;
      }
    }
  );
  // The pasted picture, as the browser reads it for the image block.
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(new Uint8Array([137, 80, 78, 71]), {
          headers: { 'Content-Type': 'image/png' },
        })
    )
  );
});
afterAll(() => vi.unstubAllGlobals());

/** A board's store with the board's formula reader (drawingBoard.ts). */
function boardStore() {
  const workspace = new TestWorkspace();
  workspace.storeExtensions = [...stores.get('store'), formulaDelta];
  workspace.meta.initialize();
  return workspace.createDoc('board').getStore();
}

/** The board's clipboard as the editor sets it up, reading HTML through
 * BlockSuite's HTML adapter. */
function boardClipboard() {
  const store = boardStore();
  let page = '';
  store.load(() => {
    page = store.addBlock('affine:page', {});
  });
  const container = new Container();
  ClipboardAdapterConfigExtension({
    adapter: HtmlAdapter,
    mimeType: 'text/html',
    priority: 90,
  }).setup(container);
  const std = { provider: container.provider(), store };
  return {
    clipboard: new BoardClipboard(std as unknown as BlockStdScope),
    page,
    store,
  };
}

function clipboardData(values: Record<string, string>) {
  const data = new DataTransfer();
  for (const [type, value] of Object.entries(values)) data.setData(type, value);
  return data;
}

/** The blocks BlockSuite's HTML paste puts in a board note: the clipboard's
 * adapters read the store's matchers, the board's formula reader among them
 * (drawingBoard.ts). */
async function noteBlocks(html: string) {
  const store = boardStore();
  const job = store.getTransformer();
  const note = await new HtmlAdapter(job, store.provider).toBlockSnapshot({
    assets: job.assetsManager,
    file: html,
  });
  return note.children.map(({ flavour, props }) => ({
    delta: (props.text as { delta?: unknown } | undefined)?.delta,
    flavour,
  }));
}

it('keeps a pasted image next to its formulas in a board note', async () => {
  const html = boardFormulaHtml(
    '<html><body><p>Let <span class="katex"><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x^2</annotation></semantics></math></span> grow, so <mjx-container display="true"><mjx-math data-latex="\\int x">∫x</mjx-math></mjx-container> holds.</p><img src="https://cdn.example/fig.png"></body></html>'
  );
  expect(await noteBlocks(html!)).toEqual([
    {
      delta: [
        { insert: 'Let ' },
        { attributes: { latex: 'x^2' }, insert: ' ' },
        { insert: ' grow, so' },
      ],
      flavour: 'affine:paragraph',
    },
    {
      delta: [{ attributes: { latex: '\\int x' }, insert: ' ' }],
      flavour: 'affine:paragraph',
    },
    { delta: [{ insert: 'holds.' }], flavour: 'affine:paragraph' },
    { delta: undefined, flavour: 'affine:image' },
  ]);
});

it('pastes the text and formulas onto the canvas, a line per block and table cells apart', () => {
  const { clipboard } = boardClipboard();
  const json = clipboard.readFromClipboard(
    clipboardData({
      'text/html':
        '<table><tr><td>1</td><td><span data-tex="x"></span></td></tr></table><p>a</p><p>b</p>',
      'text/plain': '1 x a b',
    })
  );
  const { snapshot } = JSON.parse(json['BLOCKSUITE/SNAPSHOT']) as {
    snapshot: SliceSnapshot;
  };
  expect(
    snapshot.content.map(
      ({ props }) => (props.text as { delta: unknown }).delta
    )
  ).toEqual([
    [
      { insert: '1' },
      { insert: ' ' },
      { attributes: { latex: 'x' }, insert: ' ' },
    ],
    [{ insert: 'a' }],
    [{ insert: 'b' }],
  ]);
});

it('pastes in a note through BlockSuite with the formulas marked', async () => {
  const { clipboard, page, store } = boardClipboard();
  await clipboard.paste(
    new ClipboardEvent('paste', {
      clipboardData: clipboardData({
        'text/html':
          '<p>Let <span data-tex="x^2"></span> grow</p><img src="https://cdn.example/fig.png">',
        'text/plain': 'Let x2 grow',
      }),
    }),
    store,
    page
  );
  const [note] = store.getModelById(page)?.children ?? [];
  expect(
    note?.children.map(({ flavour, props }) => ({
      delta: (props as { text?: { toDelta(): unknown } }).text?.toDelta(),
      flavour,
    }))
  ).toEqual([
    {
      delta: [
        { insert: 'Let ' },
        { attributes: { latex: 'x^2' }, insert: ' ' },
        { insert: ' grow' },
      ],
      flavour: 'affine:paragraph',
    },
    { delta: undefined, flavour: 'affine:image' },
  ]);
});
