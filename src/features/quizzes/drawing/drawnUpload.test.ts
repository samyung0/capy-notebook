import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { BoardJson } from '@/features/blocksuite/boardJson';

/* A question's canvas brings the pictures on its board with Done (Epo
   2026-12-10, P8): one its block kept keeps its asset, its file read or not
   (shown as missing), a new one goes up as an image of the quiz or bank
   question, and a sample answer uploads none. */

vi.stubGlobal(
  'fetch',
  vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' })))
);

const { drawnUpload } = await import('./DrawnSample');
const { holdDrawingPictures } = await import('./drawingValue');
const { toBase64 } = await import('@/features/blocksuite/base64');
const { boardFromJson } = await import('@/features/blocksuite/boardJson');

/** The editor's first state as board JSON (the shared conversion corpus, its
 * BlockSuite build kept out of the app project), and the board a value holds
 * built from it. */
const json = JSON.parse(
  readFileSync(
    new URL(
      '../../../../collaboration-rs/crates/server/fixtures/board-json/first-state.json',
      import.meta.url
    ),
    'utf8'
  )
) as BoardJson;
const doc = toBase64(boardFromJson(json));
const image = vi.fn(async (file: File) => ({
  assetId: `asset_image_${file.name}`,
}));
const board = vi.fn(async () => ({ assetId: 'asset_board' }));
const put = { board, image };
const kept = new Blob(['kept'], { type: 'image/png' });
const pasted = new Blob(['new'], { type: 'image/gif' });

it("keeps a canvas's kept pictures and uploads its new ones as images", async () => {
  const value = {
    board: doc,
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
    board: 'asset_board',
    image: 'asset_image_sample-answer',
    pictures: {
      hash_kept: 'asset_kept',
      hash_new: 'asset_image_picture',
      hash_unread: 'asset_unread',
    },
  });
  const sent = image.mock.calls.find(([file]) => file.name === 'picture');
  expect(sent?.[0].type).toBe('image/gif');
  expect(image).toHaveBeenCalledTimes(2);
  // The board goes as its board JSON (Epo 2026-12-12).
  expect(board).toHaveBeenCalledWith(json);
});

it('a sample answer uploads no pictures: its board holds only its canvas’s', async () => {
  image.mockClear();
  const value = {
    board: doc,
    image: 'data:image/png;base64,eA==',
    pictures: holdDrawingPictures('sample', [{ file: kept, id: 'hash_kept' }]),
  };
  expect(await drawnUpload(put)(value)).toEqual({
    board: 'asset_board',
    image: 'asset_image_sample-answer',
  });
  expect(image).toHaveBeenCalledTimes(1);
});
