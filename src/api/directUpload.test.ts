import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { del, post, putToBucket } = vi.hoisted(() => ({
  del: vi.fn(),
  post: vi.fn(),
  putToBucket: vi.fn(),
}));
vi.mock('./client', async (load) => ({
  ...(await load<typeof import('./client')>()),
  api: { del, post },
  putToBucket,
}));

import { ApiError } from './client';
import {
  sourceClientUploadId,
  uploadDirect,
  uploadRemoved,
} from './directUpload';

const path = '/workspaces/ws_1/sources/uploads';
const link = {
  headers: { 'Content-Type': 'application/pdf' },
  method: 'PUT',
  uploadId: 'up_1',
  url: 'https://bucket.example/incoming/up_1/blob.pdf?X-Amz-Signature=s',
};
const body = new Blob(['%PDF-1.7'], { type: 'application/pdf' });
const sha256Hex = /^[0-9a-f]{64}$/;

beforeEach(() => {
  vi.resetAllMocks();
  del.mockResolvedValue(undefined);
  putToBucket.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

it('opens the upload, PUTs the bytes to its link and completes it', async () => {
  post
    .mockResolvedValueOnce(link)
    .mockResolvedValueOnce({ id: 'f_1', name: 'notes.pdf' });
  const started = vi.fn();
  const progress = vi.fn();
  const file = await uploadDirect(path, { name: 'notes.pdf' }, body, {
    onProgress: progress,
    onStarted: started,
  });
  expect(post.mock.calls).toEqual([
    [path, { name: 'notes.pdf' }],
    [`${path}/up_1/complete`],
  ]);
  expect(putToBucket).toHaveBeenCalledWith(
    { headers: link.headers, url: link.url },
    body,
    progress,
    undefined
  );
  expect(started).toHaveBeenCalledOnce();
  expect(file).toEqual({ id: 'f_1', name: 'notes.pdf' });
  expect(del).not.toHaveBeenCalled();
});

it('returns the file a client id already made, sending nothing', async () => {
  post.mockResolvedValueOnce({ file: { id: 'f_1' } });
  const file = await uploadDirect(
    path,
    { clientUploadId: 'c'.repeat(64) },
    body
  );
  expect(file).toEqual({ id: 'f_1' });
  expect(putToBucket).not.toHaveBeenCalled();
  expect(post).toHaveBeenCalledOnce();
});

// Q282, amended by Epo 2026-12-02: "wait until T".
it('waits until the time an upload past its class is told, then sends its create', async () => {
  vi.useFakeTimers();
  const notBefore = new Date(Date.now() + 8000).toISOString();
  post
    .mockRejectedValueOnce(
      new ApiError(429, 'Too Many Requests', undefined, {
        code: 'upload_wait',
        notBefore,
      })
    )
    .mockResolvedValueOnce(link)
    .mockResolvedValueOnce({ id: 'f_1' });
  const waiting: boolean[] = [];
  const upload = uploadDirect(path, { name: 'notes.pdf' }, body, {
    onWaiting: (state) => waiting.push(state),
  });
  await vi.advanceTimersByTimeAsync(7000);
  expect(post).toHaveBeenCalledOnce();
  expect(waiting).toEqual([true]);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(upload).resolves.toEqual({ id: 'f_1' });
  expect(waiting).toEqual([true, false]);
  expect(post).toHaveBeenCalledTimes(3);
});

it('stops waiting when the upload is removed, holding nothing on the server', async () => {
  vi.useFakeTimers();
  post.mockRejectedValueOnce(
    new ApiError(429, 'Too Many Requests', undefined, {
      code: 'upload_wait',
      notBefore: new Date(Date.now() + 60_000).toISOString(),
    })
  );
  const controller = new AbortController();
  const upload = uploadDirect(path, {}, body, { signal: controller.signal });
  const settled = expect(upload).rejects.toBe(uploadRemoved);
  await vi.advanceTimersByTimeAsync(1000);
  controller.abort(uploadRemoved);
  await settled;
  expect(post).toHaveBeenCalledOnce();
  expect(del).not.toHaveBeenCalled();
});

it('cancels the upload when its PUT fails', async () => {
  post.mockResolvedValueOnce(link);
  putToBucket.mockRejectedValueOnce(
    new ApiError(403, 'Forbidden', undefined, { code: 'upload_incomplete' })
  );
  await expect(uploadDirect(path, {}, body)).rejects.toMatchObject({
    code: 'upload_incomplete',
  });
  expect(del).toHaveBeenCalledWith(`${path}/up_1`);
});

// A create is never aborted: a removal while it is out cancels the upload
// once it answers, so a removed file is counted once, as removed.
it('cancels as removed an upload that opens after its removal', async () => {
  const controller = new AbortController();
  let answer = (_: unknown) => undefined as void;
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      })
  );
  const started = vi.fn();
  const upload = uploadDirect(path, {}, body, {
    onStarted: started,
    signal: controller.signal,
  });
  controller.abort(uploadRemoved);
  answer(link);
  await expect(upload).rejects.toBe(uploadRemoved);
  expect(started).toHaveBeenCalledOnce();
  expect(putToBucket).not.toHaveBeenCalled();
  expect(del).toHaveBeenCalledWith(`${path}/up_1?reason=removed`);
});

// Epo 2026-12-02: destination, name, size and last-modified time.
it('names a source upload by its destination and the picked file', async () => {
  const picked = new File(['%PDF-1.7'], 'notes.pdf', { lastModified: 1 });
  const id = await sourceClientUploadId(['ws_1', undefined, null], picked);
  expect(id).toMatch(sha256Hex);
  expect(await sourceClientUploadId(['ws_1', undefined, null], picked)).toBe(
    id
  );
  expect(
    await sourceClientUploadId(['ws_2', undefined, null], picked)
  ).not.toBe(id);
  const touched = new File(['%PDF-1.7'], 'notes.pdf', { lastModified: 2 });
  expect(
    await sourceClientUploadId(['ws_1', undefined, null], touched)
  ).not.toBe(id);
});
