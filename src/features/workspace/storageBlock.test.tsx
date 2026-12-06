import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { AccountState, StorageUsageLevel, type Workspace } from '@/api/types';
import { getLocale, m } from '@/i18n';

const userToast = vi.fn();
vi.mock('@/components/ui/userToast', () => ({ userToast }));
vi.mock('@/api/hooks', () => ({
  meQuery: () => ({ queryKey: ['me'] }),
  useMe: () => ({
    data: {
      account: {
        state: AccountState.active,
        storageUsage: StorageUsageLevel.full,
      },
    },
  }),
}));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: () => null,
  useIsPhone: () => false,
}));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { createRoot } = await import('react-dom/client');
const { WorkspaceHealth, useStorageBlock } = await import('./WorkspaceHealth');

let refused: boolean | undefined;
function Make() {
  const blocked = useStorageBlock();
  return (
    <button
      onClick={() => {
        refused = blocked();
      }}
      type="button"
    >
      Make
    </button>
  );
}

// Epo 2026-12-01: making an Assignment or graded quiz on full storage shows
// the storage toast an upload refused past the limit shows, afresh each time.
it('shows the storage toast again when full storage refuses an action', async () => {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <WorkspaceHealth workspace={{ id: 'ws1' } as Workspace} />
        <Make />
      </QueryClientProvider>
    )
  );
  expect(userToast).toHaveBeenCalledTimes(1);
  await act(async () =>
    document
      .querySelector('button')
      ?.dispatchEvent(new window.Event('click', { bubbles: true }))
  );
  expect(refused).toBe(true);
  expect(userToast).toHaveBeenCalledTimes(2);
  const [entry, again] = userToast.mock.calls.map(([toast]) => toast);
  expect(again).toMatchObject({
    title: m.workspace_storage_owner_self_title(),
    variant: 'error',
  });
  expect(again.id).not.toBe(entry.id);
  act(() => root.unmount());
});
