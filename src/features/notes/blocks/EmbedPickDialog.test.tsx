import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { SourceFile } from '@/api/types';

const file = (
  id: string,
  workspaceId: string,
  workspaceName: string,
  trash: boolean
) =>
  ({
    hasBytes: true,
    id,
    kind: 'film',
    name: id,
    rights: { trash },
    sizeBytes: 1,
    workspaceId,
    workspaceName,
  }) as SourceFile;

vi.mock('@/api/hooks', () => ({
  useOwnedFiles: () => ({
    data: {
      pages: [
        {
          items: [
            file('Watched only', 'ws_b', 'Physics', false),
            file('Pendulum', 'ws_b', 'Physics', true),
            file('Mine', '', '', true),
            file('Waves', 'ws_a', 'Biology', true),
          ],
        },
      ],
    },
    hasNextPage: false,
  }),
}));
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/study/assignments/ExistingQuizPicker', async (load) => ({
  ...(await load<
    typeof import('@/features/study/assignments/ExistingQuizPicker')
  >()),
  PickList: ({ rows }: { rows?: { meta?: string; name: string }[] }) =>
    rows?.map((row) => `${row.name} (${row.meta})`).join(', '),
}));

const { EmbedPickDialog } = await import('./EmbedPickDialog');
const picker = (workspaceId: string | undefined) =>
  renderToStaticMarkup(
    <EmbedPickDialog
      kind="film"
      onClose={() => undefined}
      onClosed={() => undefined}
      onInsert={() => undefined}
      workspaceId={workspaceId}
    />
  );

// Epo 2026-12-24: whoever manages a film may link it into any item they edit,
// in any workspace or none.
it('lists the films the person manages anywhere, the item’s own place first', () => {
  expect(picker('ws_a')).toContain(
    'Waves (1 B), Pendulum (Physics), Mine (1 B)'
  );
  expect(picker('')).toContain(
    'Mine (1 B), Pendulum (Physics), Waves (Biology)'
  );
  // A bank's question takes a copy, so any film they can open.
  expect(picker(undefined)).toContain('Watched only');
});
