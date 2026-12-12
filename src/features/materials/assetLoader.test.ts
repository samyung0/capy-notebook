import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, api } from '@/api/client';
import type { CheckedEditorAsset } from '@/api/editorAssets';

/* todo-asset-loader.md (Epo 2026-12-10): checked per file before it shows,
   kept on the device, rechecked every 5 minutes while shown. */

const checkEditorAssets = vi.hoisted(() => vi.fn());
vi.mock('@/api/editorAssets', () => ({
  checkEditorAssets,
  EDITOR_ASSET_CHECK_MAX: 200,
}));
const device = vi.hoisted(() => ({
  dropped: [] as string[],
  stored: new Map<string, { blob: Blob; info: unknown }>(),
}));
vi.mock('@/lib/assetStore', () => ({
  dropStoredAsset: async (id: string) => {
    device.dropped.push(id);
    device.stored.delete(id);
  },
  readStoredAsset: async (id: string) => device.stored.get(id) ?? null,
  storeAsset: async (blob: Blob, info: { assetId: string }) => {
    device.stored.set(info.assetId, { blob, info });
  },
}));

const { AssetGone, assetUrl, forgetAssets, holdAsset, loadAsset } =
  await import('./assetLoader');

const readable = (assetId: string, purpose = 'image'): CheckedEditorAsset => ({
  assetId,
  contentType: 'image/png',
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
  materialId: 'mat_note',
  name: `${assetId}.png`,
  purpose: purpose as 'image',
  readable: true,
  sizeBytes: 3,
  url: `https://bucket/${assetId}`,
});

/** The server's answers: readable unless named gone. */
let goneIds = new Set<string>();
const download = vi.fn(async (_url: string) => new Response('png'));

beforeEach(() => {
  forgetAssets();
  goneIds = new Set();
  device.stored.clear();
  device.dropped = [];
  checkEditorAssets.mockReset();
  checkEditorAssets.mockImplementation(async (ids: string[]) => ({
    assets: ids.map((id) =>
      goneIds.has(id) ? { assetId: id, readable: false } : readable(id)
    ),
  }));
  download.mockClear();
  vi.stubGlobal('fetch', download);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('checks the ids asked together in one request, downloads once and keeps the file', async () => {
  const [a, b] = await Promise.all([loadAsset('ea_a'), loadAsset('ea_b')]);
  expect(checkEditorAssets).toHaveBeenCalledTimes(1);
  expect(checkEditorAssets.mock.calls[0]?.[0]).toEqual(['ea_a', 'ea_b']);
  expect(await a.blob?.text()).toBe('png');
  expect(b.name).toBe('ea_b.png');
  expect([...device.stored.keys()]).toEqual(['ea_a', 'ea_b']);
});

it('shows one confirmed in the last 5 minutes without asking, and checks it after', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await loadAsset('ea_a');
  await loadAsset('ea_a');
  expect(checkEditorAssets).toHaveBeenCalledTimes(1);
  expect(download).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
  await loadAsset('ea_a');
  // Checked again, shown from the device: no second download.
  expect(checkEditorAssets).toHaveBeenCalledTimes(2);
  expect(download).toHaveBeenCalledTimes(1);
});

it('takes a gone file off the device and asks again next time', async () => {
  await loadAsset('ea_a');
  forgetAssets();
  goneIds.add('ea_a');
  await expect(loadAsset('ea_a')).rejects.toBeInstanceOf(AssetGone);
  expect(device.stored.has('ea_a')).toBe(false);
  goneIds.clear();
  await loadAsset('ea_a');
  expect(checkEditorAssets).toHaveBeenCalledTimes(3);
});

it('shows the device copy when the check has no answer', async () => {
  await loadAsset('ea_a');
  forgetAssets();
  checkEditorAssets.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  expect(await (await loadAsset('ea_a')).blob?.text()).toBe('png');
  checkEditorAssets.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
  forgetAssets();
  await expect(loadAsset('ea_a')).rejects.toBeInstanceOf(ApiError);
});

it('gives the views of one file one URL, revoked once none holds it', async () => {
  vi.useFakeTimers();
  let made = 0;
  const revoked: string[] = [];
  vi.stubGlobal('URL', {
    ...URL,
    createObjectURL: () => `blob:${++made}`,
    revokeObjectURL: (url: string) => revoked.push(url),
  });
  const file = new Blob(['png']);
  const first = holdAsset('ea_a', file, () => undefined);
  const second = holdAsset('ea_a', file, () => undefined);
  expect(assetUrl('ea_a', file)).toBe('blob:1');
  expect(assetUrl('ea_a', file)).toBe('blob:1');
  first();
  vi.advanceTimersByTime(10_000);
  expect(revoked).toEqual([]);
  second();
  vi.advanceTimersByTime(10_000);
  expect(revoked).toEqual(['blob:1']);
});

it('downloads again when the file in hand failed to show', async () => {
  const shown = await loadAsset('ea_a');
  const release = holdAsset('ea_a', shown.blob, () => undefined);
  await loadAsset('ea_a', { fresh: true });
  expect(download).toHaveBeenCalledTimes(2);
  expect(device.dropped).toContain('ea_a');
  release();
});

it('streams a clip from its link and keeps nothing', async () => {
  checkEditorAssets.mockResolvedValueOnce({
    assets: [readable('ea_clip', 'audio')],
  });
  const clip = await loadAsset('ea_clip');
  expect(clip.link).toBe('https://bucket/ea_clip');
  expect(download).not.toHaveBeenCalled();
  expect(device.stored.size).toBe(0);
});

it('rechecks held files every 5 minutes and tells the views of one gone', async () => {
  vi.useFakeTimers();
  const loaded = loadAsset('ea_held');
  await vi.advanceTimersByTimeAsync(10);
  await loaded;
  const free = loadAsset('ea_free');
  await vi.advanceTimersByTimeAsync(10);
  await free;
  const gone = vi.fn();
  const release = holdAsset('ea_held', undefined, gone);
  checkEditorAssets.mockClear();
  goneIds.add('ea_held');
  await vi.advanceTimersByTimeAsync(5 * 60_000 + 10);
  expect(checkEditorAssets).toHaveBeenCalledTimes(1);
  expect(checkEditorAssets.mock.calls[0]?.[0]).toEqual(['ea_held']);
  expect(gone).toHaveBeenCalledTimes(1);
  expect(device.dropped).toContain('ea_held');
  release();
});

it('checks a saved board and caches its JSON from the dedicated board route', async () => {
  const json = { blocks: { page: { 'sys:flavour': 'affine:page' } } };
  const get = vi.spyOn(api, 'get').mockResolvedValue(json);
  try {
    checkEditorAssets.mockResolvedValueOnce({
      assets: [
        {
          assetId: 'ea_canvas',
          contentType: 'application/json',
          purpose: 'board',
          readable: true,
        },
      ],
    });
    for (let i = 0; i < 2; i++) {
      const board = await loadAsset('ea_canvas');
      expect(await board.blob?.text()).toBe(JSON.stringify(json));
    }
    expect(get).toHaveBeenCalledExactlyOnceWith(
      '/editor-assets/ea_canvas/board'
    );
  } finally {
    get.mockRestore();
  }
});
