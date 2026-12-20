import { ImageStoreExtension } from '@blocksuite/affine/blocks/image/store';
import { NoteStoreExtension } from '@blocksuite/affine/blocks/note/store';
import { ParagraphStoreExtension } from '@blocksuite/affine/blocks/paragraph/store';
import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { InlinePresetStoreExtension } from '@blocksuite/affine/inlines/preset/store';
import { HtmlAdapter } from '@blocksuite/affine/shared/adapters';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { parseHTML } from 'linkedom';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { boardFormulaHtml, formulaDelta } from './boardMathPaste';

const stores = new StoreExtensionManager([
  ImageStoreExtension,
  InlinePresetStoreExtension,
  NoteStoreExtension,
  ParagraphStoreExtension,
  RootStoreExtension,
]);

beforeAll(() => {
  const { window } = parseHTML('<html><body></body></html>');
  for (const key of ['DOMParser', 'Node', 'Element'] as const)
    vi.stubGlobal(key, window[key]);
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

/** The blocks BlockSuite's HTML paste puts in a board note: the clipboard's
 * adapters read the store's matchers, the board's formula reader among them
 * (drawingBoard.ts). */
async function noteBlocks(html: string) {
  const workspace = new TestWorkspace();
  workspace.storeExtensions = [...stores.get('store'), formulaDelta];
  workspace.meta.initialize();
  const store = workspace.createDoc('board').getStore();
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
