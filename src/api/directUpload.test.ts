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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

const toldToWait = (waitMs: number) =>
  new ApiError(429, 'Too Many Requests', undefined, {
    code: 'upload_wait',
    waitMs,
  });

// Q282, amended by Epo 2026-12-02: "wait until T". The wait is from now, so
// a clock far off the server's waits as long, plus up to a second of jitter.
it.each([
  ['a clock in step', 0],
  ['a clock an hour fast', 3_600_000],
  ['a clock an hour slow', -3_600_000],
])(
  'waits as long as an upload past its class is told with %s, then sends its create',
  async (_, skew) => {
    vi.useFakeTimers({ now: Date.now() + skew });
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    post
      .mockRejectedValueOnce(toldToWait(8000))
      .mockResolvedValueOnce(link)
      .mockResolvedValueOnce({ id: 'f_1' });
    const waiting: boolean[] = [];
    const upload = uploadDirect(path, { name: 'notes.pdf' }, body, {
      onWaiting: (state) => waiting.push(state),
    });
    await vi.advanceTimersByTimeAsync(8499);
    expect(post).toHaveBeenCalledOnce();
    expect(waiting).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(upload).resolves.toEqual({ id: 'f_1' });
    expect(waiting).toEqual([true, false]);
    expect(post).toHaveBeenCalledTimes(3);
  }
);

it('stops waiting when the upload is removed, holding nothing on the server', async () => {
  vi.useFakeTimers();
  post.mockRejectedValueOnce(toldToWait(60_000));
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

// An empty file's create writes its empty object on the server: no PUT.
it('completes an empty file with no PUT', async () => {
  post
    .mockResolvedValueOnce({ uploadId: 'up_1' })
    .mockResolvedValueOnce({ id: 'f_1' });
  await expect(uploadDirect(path, {}, new Blob([]))).resolves.toEqual({
    id: 'f_1',
  });
  expect(putToBucket).not.toHaveBeenCalled();
  expect(post).toHaveBeenLastCalledWith(`${path}/up_1/complete`);
});

// Another complete of the same upload is finishing it: nothing is cancelled.
it('leaves an upload another complete is finishing', async () => {
  post
    .mockResolvedValueOnce(link)
    .mockRejectedValueOnce(
      new ApiError(409, 'Conflict', undefined, { code: 'upload_completing' })
    );
  await expect(uploadDirect(path, {}, body)).rejects.toMatchObject({
    code: 'upload_completing',
  });
  expect(del).not.toHaveBeenCalled();
});

// A cancel that never reached the server would leave the upload holding its
// place for an hour: it is sent once more when the browser is back online.
it('sends a cancel that got no answer again once back online', async () => {
  const browser = new EventTarget();
  vi.stubGlobal('window', browser);
  post.mockResolvedValueOnce(link);
  putToBucket.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  del.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(uploadDirect(path, {}, body)).rejects.toThrow('Failed to fetch');
  expect(del).toHaveBeenCalledOnce();
  browser.dispatchEvent(new Event('online'));
  expect(del).toHaveBeenCalledTimes(2);
  expect(del).toHaveBeenLastCalledWith(`${path}/up_1`);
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

// Epo 2026-12-02: destination (a workspace and its topic), name, size and
// last-modified time.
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
  expect(
    await sourceClientUploadId(['ws_1', undefined, null, 'tp_1'], picked)
  ).not.toBe(id);
  const touched = new File(['%PDF-1.7'], 'notes.pdf', { lastModified: 2 });
  expect(
    await sourceClientUploadId(['ws_1', undefined, null], touched)
  ).not.toBe(id);
});
