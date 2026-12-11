import { beforeEach, expect, it, vi } from 'vitest';
import { m } from '@/i18n';

const MiB = 1_048_576;
const { ensureQueryData, fitImageOffThread, uploadDirect } = vi.hoisted(() => ({
  ensureQueryData: vi.fn(),
  fitImageOffThread: vi.fn(),
  uploadDirect: vi.fn(),
}));
vi.mock('./queryClient', () => ({ queryClient: { ensureQueryData } }));
vi.mock('./directUpload', () => ({ uploadDirect }));
vi.mock('@/lib/fitImageOffThread', () => ({ fitImageOffThread }));

import { uploadBankQuestionAsset, uploadEditorAsset } from './editorAssets';

const sized = (bytes: number, name: string, type: string) =>
  new File([new Uint8Array(bytes)], name, { type });

beforeEach(() => {
  vi.resetAllMocks();
  ensureQueryData.mockResolvedValue({
    audioMaxBytes: 2 * MiB,
    imageMaxBytes: MiB,
  });
  uploadDirect.mockResolvedValue({ assetId: 'asset_1' });
  fitImageOffThread.mockImplementation(async (file: File) => file);
});

// The browser checks the payer's per-file cap before it uploads (Epo
// 2026-10-22): a file over it is refused, naming the limit, before any create.
it('refuses a file over the payer cap before opening an upload', async () => {
  await expect(
    uploadEditorAsset(
      'm_1',
      sized(2 * MiB + 1, 'talk.mp3', 'audio/mpeg'),
      'audio'
    )
  ).rejects.toThrow(m.editor_import_too_large({ mb: 2 }));
  await expect(
    uploadEditorAsset('m_1', sized(MiB + 1, 'figure.gif', 'image/gif'), 'image')
  ).rejects.toThrow(m.editor_import_too_large({ mb: 1 }));
  expect(uploadDirect).not.toHaveBeenCalled();
});

it('uploads a file at the payer cap', async () => {
  const talk = sized(2 * MiB, 'talk.mp3', 'audio/mpeg');
  await expect(uploadEditorAsset('m_1', talk, 'audio')).resolves.toEqual({
    assetId: 'asset_1',
    name: 'talk.mp3',
  });
  expect(uploadDirect).toHaveBeenCalledWith(
    '/materials/m_1/editor-assets/uploads',
    {
      contentType: 'audio/mpeg',
      name: 'talk.mp3',
      purpose: 'audio',
      sizeBytes: 2 * MiB,
    },
    talk,
    { onProgress: undefined, signal: undefined }
  );
});

// Q371: the stored file takes the compressor's extension and the asset comes
// back named as the user picked it, the alt text of a note's image.
it('stores a compressed image under its new name and returns the picked name', async () => {
  fitImageOffThread.mockImplementation(
    async () =>
      new File([new Uint8Array(400)], 'marsh.webp', { type: 'image/webp' })
  );
  uploadDirect.mockResolvedValue({
    assetId: 'asset_1',
    name: 'marsh.webp',
  });
  await expect(
    uploadEditorAsset('m_1', sized(1000, 'marsh.png', 'image/png'), 'image')
  ).resolves.toEqual({ assetId: 'asset_1', name: 'marsh.png' });
  expect(uploadDirect).toHaveBeenCalledWith(
    '/materials/m_1/editor-assets/uploads',
    {
      contentType: 'image/webp',
      name: 'marsh.webp',
      purpose: 'image',
      sizeBytes: 400,
    },
    expect.objectContaining({ name: 'marsh.webp' }),
    { onProgress: undefined, signal: undefined }
  );
});

// A paste of many images uploads them a few at a time through one queue, so
// they never run past the server's 8 open uploads (Epo 2026-12-02).
it('uploads at most three editor assets at once, the rest in turn', async () => {
  const answers: ((asset: { assetId: string }) => void)[] = [];
  uploadDirect.mockImplementation(
    () => new Promise((resolve) => answers.push(resolve))
  );
  const pasted = Array.from({ length: 5 }, (_, i) =>
    uploadEditorAsset('m_1', sized(10, `figure-${i}.png`, 'image/png'), 'image')
  );
  await vi.waitFor(() => expect(uploadDirect).toHaveBeenCalledTimes(3));
  answers[0]({ assetId: 'asset_0' });
  await vi.waitFor(() => expect(uploadDirect).toHaveBeenCalledTimes(4));
  for (const [i, answer] of answers.entries())
    if (i > 0) answer({ assetId: `asset_${i}` });
  await vi.waitFor(() => expect(uploadDirect).toHaveBeenCalledTimes(5));
  answers[4]({ assetId: 'asset_4' });
  await expect(Promise.all(pasted)).resolves.toHaveLength(5);
});

// A bank question's board and picture go up through its bank (Epo
// 2026-12-08), a picture under the 2 MiB image cap every plan has.
it("uploads a bank question's image through its bank", async () => {
  const picture = sized(2 * MiB, 'canvas.png', 'image/png');
  await expect(
    uploadBankQuestionAsset('ib_1', picture, 'image')
  ).resolves.toEqual({ assetId: 'asset_1', name: 'canvas.png' });
  expect(uploadDirect).toHaveBeenCalledWith(
    '/item-banks/ib_1/question-uploads',
    {
      contentType: 'image/png',
      name: 'canvas.png',
      purpose: 'image',
      sizeBytes: 2 * MiB,
    },
    picture,
    { onProgress: undefined, signal: undefined }
  );
  expect(ensureQueryData).not.toHaveBeenCalled();
});
