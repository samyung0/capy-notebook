import type { InfiniteData } from '@tanstack/react-query';
import { expect, it } from 'vitest';
import type { CanvasPage } from '@/api/canvas';
import { qk } from '@/api/client';
import { queryClient } from '@/api/queryClient';
import { showCard } from './useCanvasCardCapture';

const BLOB = /^blob:/;

/* An uploaded canvas card shows in the cached canvas lists from its bytes,
   with no list read (one marked stale would read at the next reconnect). */

it('puts an uploaded card into every cached canvas list', () => {
  const page = (id: string): InfiniteData<CanvasPage> => ({
    pageParams: [''],
    pages: [{ items: [{ id, thumbnailUrl: 'https://old' } as never] }],
  });
  const keys = [
    [...qk.canvases, 'ws_1'],
    [...qk.canvases, ''],
  ];
  for (const key of keys) queryClient.setQueryData(key, page('cv_1'));

  showCard('cv_1', new Uint8Array([1, 2, 3]).buffer);

  for (const key of keys) {
    const data = queryClient.getQueryData<InfiniteData<CanvasPage>>(key);
    expect(data?.pages[0].items[0].thumbnailUrl).toMatch(BLOB);
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
  }
});
