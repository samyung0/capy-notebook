import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { m } from '@/i18n';
import {
  createEditorStatusStore,
  EditorSaveStatus,
} from './CenterContentHeader';

// The tooltip's words inline, as the open tooltip shows them.
vi.mock('@/components/ui/Tooltip', async (original) => {
  const real = await original<typeof import('@/components/ui/Tooltip')>();
  return {
    ...real,
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
    TooltipContent: ({ children }: { children: ReactNode }) => (
      <span data-testid="tooltip">{children}</span>
    ),
    TooltipTrigger: ({ children }: { children: ReactNode }) => (
      <span data-testid="editor-save-state">{children}</span>
    ),
  };
});

/** Final review N8: a dialog's labelled status (the Mermaid source dialog,
 * the assignment report) says where busy edits are in its tooltip, as the
 * header's status does (decision 9 A). */
it('gives a labelled busy status the busy tooltip', () => {
  const store = createEditorStatusStore();
  store.getState().report({ saveState: 'busy' });
  const html = renderToStaticMarkup(
    <EditorSaveStatus labelled store={store} />
  );
  expect(html).toContain(m.editor_status_busy());
  expect(html).toContain(
    `<span data-testid="tooltip">${m.editor_status_busy_tooltip()}</span>`
  );
});
