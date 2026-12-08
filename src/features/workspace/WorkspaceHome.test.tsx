import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock('@/api/hooks', () => ({
  useWorkspaceDashboard: () => ({
    data: { activity: [], members: 3, ownerName: 'Kate' },
  }),
  useWorkspaceRecent: () => ({ data: { files: [], materials: [] } }),
}));
vi.mock('@/components/app/SearchDialog', () => ({ SearchDialog: () => null }));
vi.mock('@/features/study/assignments/useAssignmentCount', () => ({
  useAssignmentCount: () => 4,
}));

// As WorkspaceRail.test: the locale first, then the document react-dom reads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { createRoot } = await import('react-dom/client');
const { WorkspaceHome } = await import('./WorkspaceHome');

// Board A1: a phone's landing lists the rail's pages; a row opens its page.
it('lists the pages with the assignment count and opens the one pressed', async () => {
  const onSelect = vi.fn();
  const onSettings = vi.fn();
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <WorkspaceHome
        onPreload={() => undefined}
        onSelect={onSelect}
        onSettings={onSettings}
        workspace={{ id: 'ws', kind: 'class', name: 'Bio', role: 'owner' }}
      />
    )
  );
  const rows = [...document.querySelectorAll('button')];
  const row = (label: string) =>
    rows.find((button) => button.textContent?.startsWith(label));
  expect(row(m.study_panel_assignments())?.textContent).toBe(
    `${m.study_panel_assignments()}4`
  );
  await act(async () => row(m.workspace_tab_files())?.click());
  expect(onSelect).toHaveBeenLastCalledWith('files');
  await act(async () => row(m.workspace_settings())?.click());
  expect(onSettings).toHaveBeenCalled();
  await act(async () => root.unmount());
});
