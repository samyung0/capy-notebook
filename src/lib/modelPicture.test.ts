import { expect, it, vi } from 'vitest';
import {
  bankModel,
  hasModel,
  linkedPicture,
  modelPicture,
  pictureModel,
  sharedPicture,
  splitPicture,
} from './modelPicture';

const still = new Blob(['image'], { type: 'image/webp' });
const id = 'asset_model_xyz';

it('preserves the image and its charge on a copy without embedding coordinates', async () => {
  const original = modelPicture(
    still,
    JSON.stringify({ data: 'x'.repeat(999) })
  );
  const copy = await linkedPicture(still, id, original.size);
  expect(copy.size).toBe(original.size);
  expect(await hasModel(new Blob([copy], { type: copy.type }))).toBe(true);
  expect(await hasModel(new File([still], original.name))).toBe(false);
  const split = await splitPicture(copy);
  expect(JSON.parse(split.model)).toEqual({ assetId: id });
  expect(await split.still.text()).toBe('image');
});
it('loads bank and anonymous models only on activation', async () => {
  const fetch = vi.fn(async () => new Response('model'));
  vi.stubGlobal('fetch', fetch);
  try {
    const bank = bankModel('https://bank.example/figure.model.webp');
    const share = pictureModel(
      sharedPicture(still, id, '/p/quizzes/token/assets/' + id)
    );
    expect(fetch).not.toHaveBeenCalled();
    const { signal } = new AbortController();
    expect(await bank?.(signal)).toBe('model');
    expect(await share(signal)).toBe('model');
    expect(fetch.mock.calls).toEqual([
      [
        'https://bank.example/figure.model.webp.json',
        { credentials: 'omit', signal },
      ],
      ['/p/quizzes/token/models/' + id, { credentials: 'omit', signal }],
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});
