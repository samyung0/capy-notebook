import { parseHTML } from 'linkedom';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { CardFront } from '@/features/flashcards/CardView';
import { QuestionBlockView } from '@/features/questions/QuestionView';
import { getLocale, m } from '@/i18n';

// The locale resolves before a window exists, which would make paraglide keep
// it in localStorage; then linkedom's document goes in before
// react-dom/client loads, which reads it once.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const resolveEditorAsset = vi.hoisted(() => vi.fn());
vi.mock('@/api/editorAssets', () => ({ resolveEditorAsset }));
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { MediaAssetView, RemovedAssetsContext } = await import(
  './MediaAssetView'
);

const render = (node: ReactNode) =>
  renderToStaticMarkup(
    <RemovedAssetsContext.Provider value={{ ids: new Set(['asset_gone']) }}>
      {node}
    </RemovedAssetsContext.Provider>
  );

// An image or audio clip its uploader deleted (M16) reads as removed wherever
// the material shows it: a note's image in Edit, where a missing asset would
// otherwise wait as a skeleton, a note's audio, a quiz image and a card image.
it('shows media its uploader deleted as removed', () => {
  const image = m.media_image_removed();
  expect(
    render(
      <MediaAssetView
        element={{ assetId: 'asset_gone', type: 'img' }}
        ownerId="mat_note"
      />
    )
  ).toContain(image);
  expect(
    render(
      <MediaAssetView element={{ assetId: 'asset_gone', type: 'audio' }} />
    )
  ).toContain(m.media_audio_removed());
  expect(
    render(
      <QuestionBlockView
        block={{
          height: 10,
          image: { assetId: 'asset_gone' },
          type: 'image',
          width: 10,
        }}
      />
    )
  ).toContain(image);
  expect(
    render(
      <CardFront card={{ front: 'Front', image: { assetId: 'asset_gone' } }} />
    )
  ).toContain(image);
});

// An image deleted while its note is open fails to resolve: the material's
// list is checked again, and the image reads as removed once it is listed.
it('checks the list again when an image fails to load', async () => {
  resolveEditorAsset.mockRejectedValue(new Error('not found'));
  const recheck = vi.fn();
  const root = createRoot(document.getElementById('root') as never);
  const show = (ids: string[]) =>
    act(async () =>
      root.render(
        <RemovedAssetsContext.Provider value={{ ids: new Set(ids), recheck }}>
          <MediaAssetView element={{ assetId: 'asset_new', type: 'img' }} />
        </RemovedAssetsContext.Provider>
      )
    );
  await show([]);
  await act(() => vi.waitFor(() => expect(recheck).toHaveBeenCalledOnce()));
  const text = () => document.getElementById('root')?.textContent;
  expect(text()).not.toContain(m.media_image_removed());
  await show(['asset_new']);
  expect(text()).toContain(m.media_image_removed());
  await act(async () => root.unmount());
});

// An audio clip has a toolbar and its caption under it, as an image does; the
// toolbar shows once the clip is pressed (a tap where nothing hovers) until a
// press elsewhere (Epo 2026-12-06).
it('shows an audio clip with its caption, and its toolbar once pressed', async () => {
  const { forgetAssetLinks } = await import('./resolvedAssetLinks');
  forgetAssetLinks();
  resolveEditorAsset.mockReset();
  resolveEditorAsset.mockResolvedValue({
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    url: 'https://bucket/tone.wav',
  });
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <MediaAssetView
        caption={<figcaption>A short test tone</figcaption>}
        element={{ assetId: 'asset_tone', type: 'audio' }}
        shield
        toolbar={<button type="button">Open</button>}
      />
    )
  );
  const figure = () => document.getElementById('root')!;
  await act(() =>
    vi.waitFor(() => expect(figure().querySelector('audio')).not.toBeNull())
  );
  const player = figure().querySelector('audio')!;
  const box = player.parentElement!;
  expect(box.textContent).toBe('Open');
  expect(figure().querySelector('figcaption')?.textContent).toBe(
    'A short test tone'
  );
  const press = (target: EventTarget) =>
    target.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
  // The player takes every tap itself, so the first lands on the cover.
  press(box.querySelector('[aria-hidden]')!);
  expect(box.dataset.active).toBe('');
  press(document.body);
  expect(box.dataset.active).toBeUndefined();
  await act(async () => root.unmount());
});

it('asks once for a link it still holds, and again once it failed', async () => {
  const { assetLink, forgetAssetLinks } = await import('./resolvedAssetLinks');
  forgetAssetLinks();
  resolveEditorAsset.mockReset();
  resolveEditorAsset.mockResolvedValue({
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    url: 'https://bucket/a',
  });
  const { signal } = new AbortController();
  await assetLink('asset_a', signal, false);
  await assetLink('asset_a', signal, false);
  expect(resolveEditorAsset).toHaveBeenCalledTimes(1);
  await assetLink('asset_a', signal, true);
  expect(resolveEditorAsset).toHaveBeenCalledTimes(2);
});

// A link asked offline whose failure lands once the connection is back, its
// `online` event gone before it: asked again at once, not left failed until
// the next reconnect. The second, asked online, fails and stays failed.
it('asks again at once for a link that failed offline once the connection is back', async () => {
  const { forgetAssetLinks } = await import('./resolvedAssetLinks');
  forgetAssetLinks();
  resolveEditorAsset.mockReset();
  let fail = (_error: Error) => undefined as void;
  resolveEditorAsset.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      })
  );
  resolveEditorAsset.mockRejectedValue(new TypeError('Failed to fetch'));
  const browser = { onLine: false };
  vi.stubGlobal('navigator', browser);
  const root = createRoot(document.getElementById('root') as never);
  try {
    await act(async () =>
      root.render(
        <MediaAssetView element={{ assetId: 'asset_away', type: 'img' }} />
      )
    );
    await act(() =>
      vi.waitFor(() => expect(resolveEditorAsset).toHaveBeenCalledOnce())
    );
    browser.onLine = true;
    await act(async () => fail(new TypeError('Failed to fetch')));
    await act(() =>
      vi.waitFor(() => expect(resolveEditorAsset).toHaveBeenCalledTimes(2))
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(resolveEditorAsset).toHaveBeenCalledTimes(2);
    expect(document.getElementById('root')?.textContent).toContain(
      m.material_asset_failed()
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
