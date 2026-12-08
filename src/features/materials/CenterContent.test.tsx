import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { prerenderToNodeStream } from 'react-dom/static';
import { describe, expect, it, vi } from 'vitest';
import type { Material } from '@/api/types';
import { TrashBanner } from '@/features/files/TrashBanner';
import { m } from '@/i18n';
import { ThemeProvider } from '@/theme/ThemeProvider';
import { MaterialContent } from './MaterialBody';

const provenance = {
  books: [
    {
      authors: ['Author'],
      excerptIds: ['e_1'],
      id: 'book',
      license: 'CC BY 4.0',
      title: 'Credited source book',
      version: 1,
    },
  ],
};

const block = (type: string, extra: Record<string, unknown>) => ({
  children: [{ text: '' }],
  id: `${type}_1`,
  type,
  ...extra,
});

const materials: Record<string, Partial<Material>> = {
  cards: {
    content: {
      schemaVersion: 1,
      value: [
        {
          children: [
            {
              children: [
                { children: [{ text: 'Card front' }], type: 'p' },
                { children: [{ text: 'Card back' }], type: 'p' },
              ],
              id: 'c1',
              type: 'flashcard',
            },
          ],
          id: 'fc',
          type: 'flashcards',
        },
      ],
    } as Material['content'],
    kind: 'flashcards',
  },
  diagram: {
    content: {
      schemaVersion: 1,
      value: [
        block('mermaid', {
          children: [{ children: [{ text: 'Diagram caption' }], type: 'p' }],
          source: 'graph TD; A-->B',
        }),
      ],
    } as Material['content'],
    kind: 'diagram',
  },
  note: {
    content: {
      schemaVersion: 1,
      value: [{ children: [{ text: 'Note body' }], id: 'p1', type: 'p' }],
    } as Material['content'],
    kind: 'note',
  },
  // A note whose refresh failed, or was refused: its read stays in the query.
  noteFailed: {
    content: {
      schemaVersion: 1,
      value: [{ children: [{ text: 'Note body' }], id: 'p1', type: 'p' }],
    } as Material['content'],
    kind: 'note',
  },
  noteLimited: {
    content: {
      schemaVersion: 1,
      value: [{ children: [{ text: 'Note body' }], id: 'p1', type: 'p' }],
    } as Material['content'],
    kind: 'note',
  },
  noteRefused: {
    content: {
      schemaVersion: 1,
      value: [{ children: [{ text: 'Note body' }], id: 'p1', type: 'p' }],
    } as Material['content'],
    kind: 'note',
  },
  // A note embedding one credited quiz; the read also names a credited row
  // its content no longer references.
  noteWithEmbed: {
    content: {
      schemaVersion: 1,
      value: [
        { children: [{ text: 'Note body' }], id: 'p1', type: 'p' },
        block('material_ref', { materialId: 'qz_child', refKind: 'quiz' }),
      ],
    } as Material['content'],
    embedCredits: {
      qz_child: {
        ...provenance,
        books: [
          { ...provenance.books[0], id: 'child', title: 'Embedded quiz book' },
        ],
      },
      qz_removed: {
        ...provenance,
        books: [
          { ...provenance.books[0], id: 'gone', title: 'Removed quiz book' },
        ],
      },
    },
    kind: 'note',
  },
  quiz: {
    content: { schemaVersion: 1, value: [] } as Material['content'],
    kind: 'quiz',
  },
};

vi.mock('@/api/hooks', async () => {
  const { ApiError } = await import('@/api/client');
  // Reads that failed with nothing to show.
  const failedReads: Record<string, Error> = {
    limited: new ApiError(429, 'Too Many Requests'),
    serverError: new ApiError(
      503,
      'Service Unavailable',
      undefined,
      null,
      't_1'
    ),
    unreadable: new ApiError(422, 'Unprocessable Entity', undefined, {
      code: 'material_content_unreadable',
    }),
  };
  return {
    useMaterial: (id: string) =>
      failedReads[id]
        ? {
            data: undefined,
            error: failedReads[id],
            isPending: false,
          }
        : {
            data: {
              capabilities: { canEdit: false, canEditContent: false },
              id,
              provenance,
              revision: 1,
              title: `Title ${id}`,
              updatedAt: '2026-11-10T09:00:00Z',
              workspaceId: 'ws',
              ...materials[id],
            },
            error:
              id === 'noteFailed'
                ? new ApiError(503, 'Service Unavailable')
                : id === 'noteLimited'
                  ? new ApiError(429, 'Too Many Requests')
                  : id === 'noteRefused'
                    ? new ApiError(404, 'Not Found')
                    : null,
            isPending: false,
          },
    useMe: () => ({ data: { id: 'u_1' } }),
    // A note's title and edited line (NoteHeading) over its body.
    useMoveMaterial: () => ({ mutate: () => undefined }),
    useRestoreTrashed: () => ({ isPending: false, mutate: () => {} }),
    useTopics: () => ({ data: [] }),
    useUpdateMaterial: () => ({ mutate: () => undefined }),
  };
});
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('./MaterialPreview', () => ({
  MaterialPreview: ({ content }: { content: Material['content'] }) => (
    <div>{JSON.stringify(content).includes('Note body') && 'Note body'}</div>
  ),
}));

async function render(node: ReactNode) {
  const { prelude } = await prerenderToNodeStream(
    <QueryClientProvider client={new QueryClient()}>
      <ThemeProvider>{node}</ThemeProvider>
    </QueryClientProvider>
  );
  let html = '';
  for await (const chunk of prelude) html += chunk;
  return html;
}

/** The markup of the panel's scrolling element. */
function scrollArea(html: string) {
  const open = html.lastIndexOf('<div', html.indexOf('overflow-auto'));
  const tags = /<\/?div\b[^>]*>/g;
  tags.lastIndex = open;
  let depth = 0;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    depth += tag[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return html.slice(open, tags.lastIndex);
  }
  throw new Error('the scroll area does not close');
}

// The credits scroll with the material, at the end of its document, rather
// than staying pinned under the panel.
describe('material attribution placement', () => {
  it.each([
    ['note', 'Note body'],
    ['cards', 'Card front'],
    ['quiz', 'Title quiz'],
    ['diagram', 'Diagram caption'],
  ])('ends the %s view inside its scroll area', async (id, content) => {
    const html = await render(
      <MaterialContent
        allowExternalAssets={false}
        centerQuiz={false}
        forceReadOnly={false}
        materialId={id}
        onEditorStatusChange={() => {}}
      />
    );
    const area = scrollArea(html);
    expect(area.indexOf('Credited source book')).toBeGreaterThan(
      area.indexOf(content)
    );
    expect(html.indexOf('Credited source book')).toBe(
      html.lastIndexOf('Credited source book')
    );
    // A note or diagram ends with the full footer; a quiz or flashcard set
    // with its collapsed Sources line.
    expect(area.includes('<footer')).toBe(id === 'note' || id === 'diagram');
  });
});

// The note's footer credits its own sources then each embed its content holds
// (the read's embedCredits until the embed's own read lands), never one it
// no longer holds.
it('credits the embeds the note holds in its footer', async () => {
  const html = await render(
    <MaterialContent
      allowExternalAssets={false}
      centerQuiz={false}
      forceReadOnly={false}
      materialId="noteWithEmbed"
      onEditorStatusChange={() => {}}
    />
  );
  const footer = html.slice(html.lastIndexOf('<footer'));
  expect(footer.indexOf('Embedded quiz book')).toBeGreaterThan(
    footer.indexOf('Credited source book')
  );
  expect(footer).not.toContain('Removed quiz book');
});

// A quiz or set whose stored content the rules refuse is left out of the study
// pages; opening it shows the center file error (Epo 2026-10-20).
it('shows the center file error, named by the kind it opened, for a material whose content cannot be read', async () => {
  const html = await render(
    <MaterialContent
      allowExternalAssets={false}
      centerQuiz={false}
      forceReadOnly={false}
      kind="quiz"
      materialId="unreadable"
      onEditorStatusChange={() => {}}
    />
  );
  expect(html).toContain('data-error-surface="panel"');
  expect(html).toContain('This quiz could not be loaded');
});

const opened = (materialId: string) =>
  render(
    <MaterialContent
      allowExternalAssets={false}
      centerQuiz={false}
      forceReadOnly={false}
      kind="note"
      materialId={materialId}
      onEditorStatusChange={() => {}}
    />
  );

it('keeps showing what it read while a refresh cannot answer', async () => {
  const html = await opened('noteFailed');
  expect(html).toContain('Note body');
  expect(html).not.toContain('data-error-surface');
});

it('keeps showing what it read when a refresh is rate limited', async () => {
  const html = await opened('noteLimited');
  expect(html).toContain('Note body');
  expect(html).not.toContain('data-error-surface');
});

it('offers Retry and the error id when a read fails with nothing to show', async () => {
  const html = await opened('serverError');
  expect(html).toContain('data-error-surface="panel"');
  expect(html).toContain(m.error_action_retry());
  expect(html).toContain('t_1');
});

it('offers Retry on a first read that was rate limited', async () => {
  const html = await opened('limited');
  expect(html).toContain(m.error_action_retry());
});

it('shows the center file error, not what it read, once a refresh is refused', async () => {
  const html = await opened('noteRefused');
  expect(html).toContain('data-error-surface="panel"');
  expect(html).not.toContain('Note body');
});

// Opened from the Trash, a set reads its stored cards as from Files, without
// Study; the strip says when it goes and offers Restore (Epo 2026-11-12).
it('opens a trashed set read-only, under a strip offering Restore', async () => {
  const set = await render(
    <MaterialContent
      allowExternalAssets={false}
      centerQuiz={false}
      forceReadOnly
      materialId="cards"
      onEditorStatusChange={() => {}}
      trashed
    />
  );
  expect(set).toContain('Card front');
  expect(set).not.toContain(m.action_practice());
  const strip = await render(
    <TrashBanner
      item={{ id: 'cards', kind: 'material' }}
      trash={{
        canRestore: true,
        episodeId: 'ep_1',
        purgeAfter: '2026-12-12T00:00:00Z',
      }}
      workspaceId="ws"
    />
  );
  expect(strip).toContain('2026');
  expect(strip).toContain(m.trash_restore());
});
