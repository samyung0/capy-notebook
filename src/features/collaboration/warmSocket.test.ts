import { afterEach, expect, it, vi } from 'vitest';
import { qk } from '@/api/client';
import { queryClient } from '@/api/queryClient';

/* A page's first room opens the tab's socket beside its token request, at
   the URL /api/me names (Epo 2026-11-30); once a room has used a socket this
   page load, that socket. */

vi.mock('@/api/auth', () => ({ USE_MSW: false }));
const socket = vi.hoisted(() => ({
  tab: null as string | null,
  warm: vi.fn((_url: string) => () => undefined),
}));
vi.mock('./socket', () => ({
  CollabSocket: { tabUrl: () => socket.tab, warm: socket.warm },
}));

const { warmTabSocket } = await import('./warmSocket');

afterEach(() => {
  socket.tab = null;
  socket.warm.mockClear();
  queryClient.clear();
});

it('warms the URL /api/me names before any socket this page load', () => {
  queryClient.setQueryData(qk.me, { collaborationUrl: 'wss://collab.test' });
  warmTabSocket();
  expect(socket.warm).toHaveBeenCalledWith('wss://collab.test');
});

it("warms the tab's socket once a room has used one", () => {
  queryClient.setQueryData(qk.me, { collaborationUrl: 'wss://collab.test' });
  socket.tab = 'wss://tab.test';
  warmTabSocket();
  expect(socket.warm).toHaveBeenCalledWith('wss://tab.test');
});
