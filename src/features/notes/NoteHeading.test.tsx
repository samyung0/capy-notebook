import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Material } from '@/api/types';

const reported: unknown[] = [];
// linkedom's document before react-dom/client loads, which reads it once.
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, {
  document,
  IS_REACT_ACT_ENVIRONMENT: true,
  // The app keeps small preferences there; Node has none.
  localStorage: {
    getItem: () => null,
    removeItem: () => undefined,
    setItem: () => undefined,
  },
  // The title follows its column's width; linkedom lays nothing out.
  ResizeObserver: class {
    disconnect() {
      // Nothing is observed.
    }
    observe() {
      // Nothing is observed.
    }
  },
  // React reports a render error here; linkedom's own event dispatch cannot.
  reportError: (error: unknown) => reported.push(error),
  window,
});
vi.mock('@/api/auth', () => ({
  authHeaders: async () => ({}),
  USE_MSW: false,
}));
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { api } = await import('@/api/client');
const { NoteHeading } = await import('./NoteHeading');
afterEach(() => vi.restoreAllMocks());

const material = {
  capabilities: { canEdit: true },
  createdAt: '2026-11-02T08:00:00Z',
  id: 'mat_1',
  lastEditedBy: 'Kate Malone',
  tags: [{ id: 'tag_1', value: 'cell biology' }],
  title: 'Cellular respiration',
  topicId: null,
  updatedAt: '2026-11-10T06:02:00Z',
  workspaceId: 'ws_1',
} as Material;

async function show(file: Material | null = material) {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <NoteHeading
          fullWidth={false}
          material={file ?? undefined}
          onEnter={() => undefined}
          readonly={false}
          title={material.title}
        />
      </QueryClientProvider>
    )
  );
  return root;
}

// The title at the top of a note is the file's name (Epo 2026-11-10, mock P1).
it('renames the file when the title is changed and left', async () => {
  const patch = vi.spyOn(api, 'patch').mockResolvedValue({});
  const root = await show();
  const field = document.querySelector('textarea') as HTMLTextAreaElement;
  expect(field.value).toBe('Cellular respiration');
  await act(async () => {
    field.value = 'Respiration notes';
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    field.dispatchEvent(new window.Event('focusout', { bubbles: true }));
  });
  await vi.waitFor(() =>
    expect(patch).toHaveBeenCalledWith('/materials/mat_1/metadata', {
      title: 'Respiration notes',
    })
  );
  expect(reported).toEqual([]);
  await act(async () => root.unmount());
});

// Under the title, one line of who last edited it and when, then its tags
// (Epo 2026-12-08, board NoteTags); an editor gets Add tag.
it('shows who last edited the note, when, and its tags', async () => {
  const root = await show();
  const text = document.querySelector('[data-note-heading]')?.textContent ?? '';
  expect(text).toContain('Last edited by Kate Malone on Nov 10, 2026');
  expect(text).toContain('# cell biology');
  expect(text).toContain('Add tag');
  expect(reported).toEqual([]);
  await act(async () => root.unmount());
});

// A note paints before its read answers (NoteBody): the name alone, read-only,
// in the same box the editor's title takes.
it('shows the name read-only until the file is known', async () => {
  const root = await show(null);
  const field = document.querySelector('textarea') as HTMLTextAreaElement;
  expect(field.value).toBe('Cellular respiration');
  // linkedom keeps React's attribute name as written.
  expect(field.hasAttribute('readOnly')).toBe(true);
  // The banner's box is there already, as tall as the banner (Epo 2026-12-14).
  expect(
    document.querySelector('[data-item-banner]')?.getAttribute('class')
  ).toContain('h-40');
  expect(reported).toEqual([]);
  await act(async () => root.unmount());
});
