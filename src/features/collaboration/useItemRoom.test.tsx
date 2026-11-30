import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';

/* The page's item room while it reads the room's device copy (Epo
   2026-11-30): the token is asked already, and the room takes it. */

const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const connects = vi.hoisted(() => ({ count: 0 }));
vi.mock('./roomProvider', () => ({
  RoomProvider: class {
    connect() {
      connects.count += 1;
    }
    destroy() {}
    disconnect() {}
  },
}));
vi.mock('@/api/hooks', () => ({
  getMaterialCollaborationToken: vi.fn(async () => ({
    access: 'read',
    room: 'material:q:schema:1',
    token: 't',
    url: 'ws://x',
  })),
}));
vi.mock('./warmSocket', () => ({
  warmSocket: () => () => undefined,
  warmTabSocket: () => () => undefined,
}));
vi.mock('@/api/queryClient', () => ({ queryClient: {} }));
vi.mock('@/components/ui/userToast', () => ({ userToast: vi.fn() }));

const { createRoot } = await import('react-dom/client');
const { getMaterialCollaborationToken } = await import('@/api/hooks');
const { useItemRoom } = await import('./itemRoom');

function Probe({ ready }: { ready: boolean }) {
  useItemRoom('q', 'quiz', true, { ready });
  return null;
}

it('asks for the token while its copy is read, and the room starts on it', async () => {
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Probe ready={false} />));
  expect(getMaterialCollaborationToken).toHaveBeenCalledTimes(1);
  expect(connects.count).toBe(0);
  await act(async () => root.render(<Probe ready />));
  expect(connects.count).toBe(1);
  expect(getMaterialCollaborationToken).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
});
