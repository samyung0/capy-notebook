import {
  type InfiniteData,
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { api, qk } from './client';
import { useRestoreTrashed } from './hooks';
import { holdListRefetches } from './queryClient';
import type { TrashItem } from './types';

vi.mock('./auth', () => ({ authHeaders: async () => ({}), USE_MSW: false }));
afterEach(() => vi.restoreAllMocks());

type TrashPage = { items: TrashItem[] };
const item = (id: string) =>
  ({ episodeId: `ep_${id}`, id, kind: 'file' }) as unknown as TrashItem;

// Epo 2026-12-01: Select all, then Restore, sends one request per item and
// reads the shown list once after the run, not after every item.
it('reads the shown list once after a bulk run', async () => {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  let reads = 0;
  const items = ['a', 'b', 'c'].map(item);
  const trash = new InfiniteQueryObserver<
    TrashPage,
    Error,
    InfiniteData<TrashPage>,
    readonly unknown[],
    string
  >(client, {
    getNextPageParam: () => undefined,
    initialPageParam: '',
    queryFn: () => {
      reads += 1;
      return { items: reads === 1 ? items : [] };
    },
    queryKey: [...qk.trash(), {}],
  });
  const stop = trash.subscribe(() => undefined);
  await vi.waitFor(() => expect(reads).toBe(1));
  const post = vi.spyOn(api, 'post').mockResolvedValue({});
  let restore: ReturnType<typeof useRestoreTrashed>['mutateAsync'] | undefined;
  function Probe() {
    restore = useRestoreTrashed().mutateAsync;
    return null;
  }
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(Probe))
  );
  try {
    await holdListRefetches(client, async () => {
      for (const target of items) await restore?.(target);
      // Each restored item has left the list already, with nothing read.
      expect(trash.getCurrentResult().data?.pages[0].items).toEqual([]);
      expect(reads).toBe(1);
      // A stream patch writes the list meanwhile; the end reads it still.
      client.setQueryData([...qk.trash(), {}], {
        pageParams: [''],
        pages: [{ items: [] }],
      });
    });
    expect(post).toHaveBeenCalledTimes(3);
    await vi.waitFor(() => expect(reads).toBe(2));
  } finally {
    stop();
    client.clear();
  }
});
