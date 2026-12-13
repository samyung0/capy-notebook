import { parseHTML } from 'linkedom';
import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';
import type { CoverConfig, Workspace } from '@/api/types';
import { getLocale } from '@/i18n';

// The locale resolves before a window exists, then linkedom's document goes
// in before react-dom/client loads.
getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const clone = vi.hoisted(() =>
  vi.fn(() =>
    Promise.resolve({ skippedMaterials: 0, workspace: { id: 'ws_copy' } })
  )
);
vi.mock('@/api/hooks', () => ({
  useCloneWorkspace: () => ({ mutateAsync: clone }),
  useMe: () => ({ data: { name: 'Kate Malone' } }),
}));
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => () => Promise.resolve(),
}));
vi.mock('@/lib/analytics', () => ({ trackItemCloned: () => {} }));
vi.mock('@/components/ui/userToast', () => ({ userToast: () => {} }));
vi.mock('./CloneItemDialog', () => ({ cloneErrorMessage: () => '' }));
vi.mock('./CoverPicker', () => ({ randomSeed: () => 'draftseed' }));
// The fields beside the cover's own are left out; the cover field keeps the
// form's value, untouched.
vi.mock('./CoverField', () => ({ CoverField: () => null }));
vi.mock('./WorkspaceKindField', () => ({ WorkspaceKindField: () => null }));
vi.mock('@/components/ui/IconPicker', () => ({ IconPicker: () => null }));
vi.mock('@/components/ui/TagSelect', () => ({ TagSelect: () => null }));
vi.mock('@/components/ui/Dialog', () => ({
  DialogFooter: () => null,
  DialogHeaderAction: () => null,
  SimpleDialog: ({
    children,
    formId,
    onSubmit,
  }: {
    children: ReactNode;
    formId: string;
    onSubmit: () => void;
  }) => (
    <form id={formId} onSubmit={onSubmit}>
      {children}
    </form>
  ),
  useIsPhone: () => false,
}));

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { CloneWorkspaceDialog } = await import('./CloneWorkspaceDialog');
const { WorkspaceFormEditDialog } = await import('./WorkspaceFormEditDialog');
const { submittedValues } = await import('./WorkspaceFormDialog');

const imageCover: CoverConfig = {
  asset: 'asset_cover_1',
  color: '#14708a',
  imageUrl: 'https://cdn.test/cover.webp',
  style: 'image',
  x: 0.5,
  y: 0.6,
};
const workspace = {
  cover: imageCover,
  description: '',
  iconId: 'waves-01',
  id: 'ws_bio',
  isOwner: true,
  name: 'Biology 101',
  privacy: 'private',
  tags: [],
  topicCount: 0,
} as unknown as Workspace;

async function submit(element: ReactNode) {
  const root = createRoot(document.getElementById('root') as never);
  await act(async () => root.render(element));
  await act(async () => {
    document
      .querySelector('form')
      ?.dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true })
      );
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });
  act(() => root.unmount());
}

// An image cover takes no seed (the API refuses one), so the copy keeps the
// source's image as it stands.
it('clones an image-covered workspace with its image cover, unseeded', async () => {
  await submit(
    <CloneWorkspaceDialog open setOpen={() => {}} workspace={workspace} />
  );
  expect(clone).toHaveBeenCalledWith({
    body: expect.objectContaining({
      cover: {
        asset: 'asset_cover_1',
        color: '#14708a',
        style: 'image',
        x: 0.5,
        y: 0.6,
      },
    }),
    id: 'ws_bio',
  });
});

// Saving other fields leaves the cover as the server keeps it.
it('saves settings without the cover it did not change', async () => {
  const save = vi.fn((_values: object) => Promise.resolve());
  await submit(
    <WorkspaceFormEditDialog
      onSubmit={save}
      open
      setOpen={() => {}}
      workspace={workspace}
    />
  );
  expect(save).toHaveBeenCalledWith({
    description: '',
    iconId: 'waves-01',
    name: 'Biology 101',
    tags: [],
  });
});

it("gives a new workspace's art cover the seed its preview drew with", () => {
  expect(
    submittedValues(
      { cover: { color: '#2a78d6', style: 'symbols' }, name: 'Physics' },
      'create',
      true,
      'draftseed'
    ).cover
  ).toEqual({ color: '#2a78d6', seed: 'draftseed', style: 'symbols' });
});

it('keeps the automatic banner shown when creating a workspace', () => {
  expect(
    submittedValues({ cover: null, name: 'Cells' }, 'create', false, 'abc')
      .cover
  ).toMatchObject({ seed: 'abc', style: 'abstract' });
});
