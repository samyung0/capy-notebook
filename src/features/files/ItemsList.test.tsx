import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Item, MaterialListItem } from '@/api/types';
import { getLocale, m } from '@/i18n';

// The locale resolves before a window exists, which would make paraglide keep
// it in localStorage; then linkedom's document goes in before
// react-dom/client loads, which reads it once.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const list = vi.hoisted(() => ({ items: [] as Item[] }));
vi.mock('@/api/hooks', () => {
  const mutation = () => ({ mutate: vi.fn(), mutateAsync: vi.fn() });
  return {
    filmsShownInQuery: () => ({
      queryFn: () => ({ others: 0, titles: [] }),
      queryKey: ['films'],
    }),
    useCreateFlashcardSet: mutation,
    useCreateQuiz: mutation,
    useCreateStandaloneNote: mutation,
    useDeleteEditorAsset: mutation,
    useDeleteMaterial: mutation,
    useDeleteOwnedFile: mutation,
    useDeleteOwnedMaterial: mutation,
    useDeletePaper: mutation,
    useItems: () => ({
      data: { pages: [{ items: list.items }] },
      fetchStatus: 'idle',
      hasNextPage: false,
      isLoading: false,
    }),
    useRetryFileProcessing: mutation,
    useRetryingFileIds: () => [],
    useUpdateMaterial: mutation,
    useWorkspaces: () => ({ data: [] }),
  };
});
vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    params,
    to,
  }: {
    children: ReactNode;
    params?: Record<string, string>;
    to: string;
  }) => (
    <a href={to.replace(/\$(\w+)/g, (_, key) => params?.[key] ?? '')}>
      {children}
    </a>
  ),
  linkOptions: <T,>(options: T) => options,
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
}));
vi.mock('usehooks-ts', () => ({ useMediaQuery: () => true }));
vi.mock('@/components/app/layout', () => ({
  PageBody: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/app/ListEnd', () => ({ ListEnd: () => null }));
vi.mock('@/components/app/ListToolbar', async (original) => ({
  ...(await original<typeof import('@/components/app/ListToolbar')>()),
  ListToolbar: () => null,
}));
vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ items }: { items: { label: string }[] }) =>
    items.map((item) => (
      <button data-menu={item.label} key={item.label} type="button">
        {item.label}
      </button>
    )),
}));
// Dialogs stay closed in these renders.
vi.mock('@/components/ui/Dialog', () => ({
  ConfirmDialog: () => null,
  SimpleDialog: () => null,
}));
vi.mock('@/features/workspace/ContentActions', () => ({
  ContentActions: () => null,
  ContentPropertiesDialog: () => null,
  downloadMenuItems: () => [],
}));
vi.mock('@/features/workspace/WorkspaceHealth', () => ({
  useAccountFrozen: () => false,
}));
vi.mock('@/features/workspace/AddSourceDialog', () => ({
  AddSourceDialog: () => null,
}));

const { deleteCopy, ItemsList } = await import('./ItemsList');

const at = new Date().toISOString();
const block = (fields: Partial<MaterialListItem>): Item => ({
  material: {
    createdAt: at,
    id: 'm_1',
    isOwner: true,
    kind: 'note',
    preview: undefined,
    privacy: 'private',
    sizeBytes: 1024,
    title: 'Cell notes',
    topicName: '',
    updatedAt: at,
    workspaceId: '',
    workspaceName: '',
    ...fields,
  } as MaterialListItem,
  type: 'material',
});
const ITEMS: Item[] = [
  {
    file: {
      addedAt: at,
      id: 'f_1',
      kind: 'pdf',
      name: 'Lecture 1.pdf',
      sizeBytes: 2048,
      status: 'ready',
    } as Extract<Item, { type: 'file' }>['file'],
    type: 'file',
  },
  {
    submission: {
      assignmentId: 'as_1',
      bytes: 4096,
      createdAt: at,
      id: 'f_2',
      kind: 'pdf',
      name: 'My answers.pdf',
      quizName: 'Past paper',
      workspaceId: 'ws_1',
      workspaceName: 'Biology',
    },
    type: 'submission',
  },
  block({}),
  {
    embed: {
      assetId: 'ea_1',
      createdAt: at,
      lostAccess: false,
      materialId: 'm_1',
      materialKind: 'note',
      materialTitle: 'Cell notes',
      name: 'mitosis.png',
      purpose: 'image',
      sizeBytes: 2048,
      workspaceName: '',
    },
    type: 'embed',
  },
];

const render = (view: 'list' | 'grid' = 'list') =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ItemsList
        headerSlot={null}
        onBusyChange={() => undefined}
        onViewChange={() => undefined}
        view={view}
      />
    </QueryClientProvider>
  );

// Epo 2026-11-09: to the user each of them is a file, so they list together,
// each with its own details.
it('lists files, submissions, blocks and embeds as one list', () => {
  list.items = ITEMS;
  const html = render();
  for (const name of ['Lecture 1.pdf', 'My answers.pdf', 'Cell notes'])
    expect(html).toContain(`aria-label="Select ${name}"`);
  // An image is named by the note it sits in, and drawn as what it is.
  expect(html.match(/aria-label="Select Cell notes"/g)).toHaveLength(2);
  expect(html).toContain(`${m.file_kind_image()} · 2 KB`);
  expect(html).toContain('#image"');
  // A submission names its assignment.
  expect(html).toContain('Past paper · 4 KB');
});

// All files lists other members' blocks: they open, study and clone there,
// and only their owner renames or deletes them.
// A cover image the caller uploaded (Epo 2026-12-05) is named after its item
// and deleted for good, its item losing the image.
it('lists a cover image by its item', () => {
  const cover: Item = {
    embed: {
      assetId: 'ea_2',
      coverOf: 'bank',
      createdAt: at,
      lostAccess: false,
      materialKind: 'quiz',
      materialTitle: '',
      name: 'cells.webp',
      purpose: 'cover',
      sizeBytes: 2048,
      workspaceName: '',
    },
    type: 'embed',
  };
  list.items = [cover];
  const html = render();
  expect(html).toContain(
    `aria-label="Select ${m.files_cover_of({ name: m.bank_my_bank() })}"`
  );
  expect(html).toContain(`${m.file_kind_image()} · 2 KB`);
  expect(deleteCopy([cover]).body).toBe(
    m.files_cover_delete_body({ name: 'cells.webp' })
  );
});

// A bank question's film (Epo 2026-12-23) is listed as its pictures are: under
// the bank, with nothing to open, and deleted for good.
it("lists a bank question's film as the bank's", () => {
  const film: Item = {
    embed: {
      assetId: 'f_film',
      bank: true,
      createdAt: at,
      lostAccess: false,
      materialKind: 'quiz',
      materialTitle: '',
      name: 'wave.cmv',
      purpose: 'film',
      sizeBytes: 2048,
      workspaceName: '',
    },
    type: 'embed',
  };
  list.items = [film];
  const html = render();
  expect(html).toContain(
    `aria-label="Select ${m.question_ui_question_bank()}"`
  );
  expect(html).toContain(`${m.file_kind_film()} · 2 KB`);
  expect(html).toContain(`data-menu="${m.trash_delete_forever()}"`);
  expect(deleteCopy([film]).body).toBe(
    m.files_bank_media_delete_body({ name: 'wave.cmv' })
  );
});

it("offers another member's block only what the caller may do", () => {
  list.items = [block({})];
  const own = render();
  expect(own).toContain(`data-menu="${m.action_rename()}"`);
  expect(own).toContain(`data-menu="${m.action_delete()}"`);
  list.items = [block({ isOwner: false })];
  const theirs = render();
  expect(theirs).toContain(`data-menu="${m.action_clone_to()}"`);
  expect(theirs).not.toContain(`data-menu="${m.action_rename()}"`);
  expect(theirs).not.toContain(`data-menu="${m.action_delete()}"`);
});

it('confirms what a deletion does: trash, for good, or both', () => {
  const [file, submission, material, embed] = ITEMS;
  expect(deleteCopy([file, material]).title).toBe(
    m.files_delete_selected_title()
  );
  expect(deleteCopy([embed]).body).toBe(
    m.files_lost_media_delete_body({ name: 'mitosis.png' })
  );
  expect(deleteCopy([submission]).title).toBe(m.submissions_delete_title());
  expect(deleteCopy([file, embed])).toEqual({
    body: m.files_delete_mixed_body({ count: 2 }),
    title: m.files_delete_mixed_title(),
  });
});

it('shares the quiz artwork and set banner in the selectable Files grid', () => {
  list.items = [
    block({
      id: 'quiz_1',
      kind: 'quiz',
      preview: {
        first: { options: ['A', 'B'], stem: 'Which organelle?', type: 'mcq' },
        kind: 'quiz',
        questionCount: 12,
      },
      questionCount: 12,
      title: 'Cell biology',
    }),
    block({
      cardCount: 6,
      cover: {
        asset: 'asset_set',
        color: '#7866cf',
        imageUrl: 'https://bucket.example/cells.webp',
        style: 'image',
        x: 0.25,
        y: 0.5,
      },
      id: 'set_1',
      kind: 'flashcards',
      title: 'Study cells',
    }),
  ];
  const html = render('grid');
  expect(html).toContain('aria-label="Select Cell biology"');
  expect(html).toContain('data-art="orbit"');
  expect(html).toContain('12 questions');
  expect(html).toContain('src="https://bucket.example/cells.webp"');
  expect(html).toContain('object-position:25% 50%');
});
