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

import { uploadEditorAsset } from './editorAssets';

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
