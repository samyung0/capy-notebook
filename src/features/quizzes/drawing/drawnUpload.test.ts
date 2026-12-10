import { expect, it, vi } from 'vitest';

/* A question's canvas brings the pictures on its board with Done (Epo
   2026-12-10, P8): one its block kept keeps its asset, its file read or not
   (shown as missing), a new one goes up as an image of the quiz or bank
   question, and a sample answer uploads none. */

vi.mock('@/features/blocksuite/boardAsset', () => ({
  boardFile: (packed: ArrayBuffer, name: string) => new File([packed], name),
  gzipBoard: async () => new ArrayBuffer(1),
}));
vi.stubGlobal(
  'fetch',
  vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' })))
);

const { drawnUpload } = await import('./DrawnSample');
const { holdDrawingPictures } = await import('./drawingValue');

const put = vi.fn(async (file: File, purpose: 'image' | 'board') => ({
  assetId: `asset_${purpose}_${file.name}`,
}));
const kept = new Blob(['kept'], { type: 'image/png' });
const pasted = new Blob(['new'], { type: 'image/gif' });

it("keeps a canvas's kept pictures and uploads its new ones as images", async () => {
  const value = {
    board: 'AA==',
    image: 'data:image/png;base64,eA==',
    pictures: holdDrawingPictures(
      'canvas',
      [
        { file: kept, id: 'hash_kept' },
        { file: pasted, id: 'hash_new' },
      ],
      ['hash_unread']
    ),
  };
  const stored = await drawnUpload(put)(value, {
    kept: {
      hash_gone: 'asset_gone',
      hash_kept: 'asset_kept',
      hash_unread: 'asset_unread',
    },
  });
  expect(stored).toEqual({
    board: 'asset_board_sample.ydoc.gz',
    image: 'asset_image_sample-answer',
    pictures: {
      hash_kept: 'asset_kept',
      hash_new: 'asset_image_picture',
      hash_unread: 'asset_unread',
    },
  });
  const sent = put.mock.calls.find(([file]) => file.name === 'picture');
  expect(sent?.[0].type).toBe('image/gif');
  expect(sent?.[1]).toBe('image');
  expect(put).toHaveBeenCalledTimes(3);
});

it('a sample answer uploads no pictures: its board holds only its canvas’s', async () => {
  put.mockClear();
  const value = {
    board: 'AA==',
    image: 'data:image/png;base64,eA==',
    pictures: holdDrawingPictures('sample', [{ file: kept, id: 'hash_kept' }]),
  };
  expect(await drawnUpload(put)(value)).toEqual({
    board: 'asset_board_sample.ydoc.gz',
    image: 'asset_image_sample-answer',
  });
  expect(put).toHaveBeenCalledTimes(2);
});
