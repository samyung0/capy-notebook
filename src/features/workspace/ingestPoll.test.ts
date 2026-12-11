import { focusManager } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', async (load) => {
  const client = await load<typeof import('@/api/client')>();
  return { ...client, api: { ...client.api, get } };
});

const { INGEST_POLL_MS, watchIngest } = await import('./ingestPoll');

const asked = () =>
  get.mock.calls.map(([path]) =>
    new URL(String(path), 'http://x').searchParams.get('id')
  );
const answer = (...files: { id: string; status: string }[]) =>
  get.mockResolvedValueOnce({
    items: files.map((file) => ({ ...file, workspaceId: 'ws_1' })),
  });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  focusManager.setFocused(undefined);
  vi.useRealTimers();
  get.mockReset();
});

// Epo 2026-12-01: one request for every file still ingesting, not one per
// file, until each is ready, failed or gone.
it('asks after every file still ingesting in one request', async () => {
  const ready = vi.fn();
  const gone = vi.fn();
  watchIngest('f_1', { onEnd: ready });
  watchIngest('f_2', { onEnd: gone });
  answer({ id: 'f_1', status: 'ready' }, { id: 'f_2', status: 'processing' });
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS);
  expect(asked()).toEqual(['f_1,f_2']);
  expect(ready).toHaveBeenCalledOnce();
  expect(gone).not.toHaveBeenCalled();

  answer();
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS);
  expect(asked()).toEqual(['f_1,f_2', 'f_2']);
  expect(gone).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS * 3);
  expect(get).toHaveBeenCalledTimes(2);
});

it('asks nothing from a hidden tab, and asks at once when it shows', async () => {
  focusManager.setFocused(false);
  const unwatch = watchIngest('f_3');
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS * 3);
  expect(get).not.toHaveBeenCalled();
  answer({ id: 'f_3', status: 'processing' });
  focusManager.setFocused(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(asked()).toEqual(['f_3']);
  unwatch();
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS * 2);
  expect(get).toHaveBeenCalledOnce();
});

// An upload's next wave waits on its files, so those are asked after from a
// hidden tab too.
it('asks from a hidden tab while an upload waits on the file', async () => {
  focusManager.setFocused(false);
  const ended = vi.fn();
  watchIngest('f_4', { background: true, onEnd: ended });
  answer({ id: 'f_4', status: 'ready' });
  await vi.advanceTimersByTimeAsync(INGEST_POLL_MS);
  expect(asked()).toEqual(['f_4']);
  expect(ended).toHaveBeenCalledOnce();
});
