import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
Object.assign(globalThis, {
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});

const { post } = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('@/api/client', async (original) => ({
  ...(await original<typeof import('@/api/client')>()),
  api: { post },
}));
vi.mock('@/components/ui/Dialog', () => ({
  ConfirmDialog: ({
    body,
    children,
    disabled,
  }: {
    body: ReactNode;
    children: ReactNode;
    disabled: boolean;
  }) => (
    <div>
      {body}
      {children}
      <button disabled={disabled} type="button" />
    </div>
  ),
}));

const { createRoot } = await import('react-dom/client');
const { WorkspaceDeleteDialog } = await import('./WorkspaceDeleteDialog');

/** The open dialog once its lookup answered. */
async function open() {
  const host = document.createElement('div');
  const root = createRoot(host);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <WorkspaceDeleteDialog
          onClose={() => {}}
          onConfirm={() => {}}
          open
          workspace={{ id: 'ws_1', name: 'Biology' }}
        />
      </QueryClientProvider>
    )
  );
  await act(() => new Promise((r) => setTimeout(r, 20)));
  const at = {
    alert: host.querySelector('[role="alert"]')?.textContent,
    disabled: host.querySelector('button')?.disabled,
    text: host.textContent,
  };
  await act(async () => root.unmount());
  return at;
}

// Epo 2026-12-24, "warn for any item": where a workspace's films are shown
// outside it is said before it goes for good.
it('names where the films of a workspace are shown', async () => {
  post.mockResolvedValueOnce({ others: 1, titles: ['Waves'] });
  const { disabled, text } = await open();
  expect(post).toHaveBeenCalledWith('/files/shown-in', { workspaceId: 'ws_1' });
  expect(text).toContain('Its films are shown in "Waves" and 1 private file.');
  expect(disabled).toBe(false);
});

it('says so when it cannot tell, and waits', async () => {
  post.mockRejectedValueOnce(new Error('offline'));
  const { alert, disabled } = await open();
  expect(alert).toBeTruthy();
  expect(disabled).toBe(true);
});
