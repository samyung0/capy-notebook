import { parseHTML } from 'linkedom';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import type { Submission } from '@/api/types';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const file = (id: string, name: string) => ({
  id,
  kind: 'pdf',
  marked: false,
  name,
  revision: 1,
  sizeBytes: 2048,
  status: 'ready',
});
const rows: Submission[] = [
  {
    assignmentBytes: 4096,
    assignmentId: 'as_exam',
    assignmentTitle: 'Mock exam',
    attemptId: 'at_1',
    files: [file('f_p1', 'page 1.pdf'), file('f_p2', 'page 2.pdf')],
    graded: true,
    memberId: 'u_ava',
    memberName: 'Ava Chen',
    sizeBytes: 4096,
    submittedAt: '2026-12-02T10:00:00Z',
  },
  {
    assignmentBytes: 2048,
    assignmentId: 'as_lab',
    assignmentTitle: 'Lab write-up',
    files: [file('f_lab', 'write-up.pdf')],
    graded: false,
    memberId: 'u_ben',
    memberName: 'Ben Ortiz',
    sizeBytes: 2048,
    submittedAt: '2026-12-01T10:00:00Z',
  },
];
const remove = vi.fn();
vi.mock('@/api/hooks', () => ({
  useDeleteSubmission: () => ({ isPending: false, mutate: remove }),
  useSubmissionFiles: () => ({
    data: { pages: [{ assignments: [], items: rows, members: [] }] },
    isError: false,
    isPending: false,
  }),
}));
// The ⋮ menu's items as plain buttons, as its dropdown would offer them.
vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ items }: { items: { label: string; onClick: () => void }[] }) =>
    items.map((item) => (
      <button key={item.label} onClick={item.onClick} type="button">
        {item.label}
      </button>
    )),
}));
const confirm = vi.fn();
vi.mock('@/components/ui/Dialog', () => ({
  ConfirmDialog: (props: {
    body: string;
    danger?: boolean;
    onConfirm: () => void;
    open: boolean;
    title: string;
  }) => {
    confirm(props);
    return props.open ? (
      <button data-confirm onClick={props.onConfirm} type="button">
        {props.title}
      </button>
    ) : null;
  },
}));
const viewer = vi.fn();
vi.mock('./SubmissionFilePane', () => ({
  SubmissionFileDialog: (props: object) => {
    viewer(props);
    return <div data-viewer />;
  },
}));
vi.mock('@/components/app/ListToolbar', () => ({
  FilterPopover: () => null,
  toggleValue: (values: string[]) => values,
}));
vi.mock('@/components/app/ListEnd', () => ({ ListEnd: () => null }));
vi.mock('@/lib/useLoadingReveal', () => ({ useLoadingReveal: () => null }));

const { createRoot } = await import('react-dom/client');
const { SubmissionFiles } = await import('./SubmissionFiles');

const host = document.createElement('div');
document.body.append(host);
const show = async (manages: boolean) => {
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <SubmissionFiles
        manages={manages}
        scrollRef={{ current: null }}
        workspaceId="ws1"
      />
    )
  );
  return root;
};
const click = (el: Element | undefined) =>
  act(async () => {
    el?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
// The wide table's button; the phones' list repeats each one.
const button = (text: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === text);

// Epo 2026-12-02, S1: staff see each assignment with its size and its
// members' submissions, open one to its files, open a file in the viewer
// (marking only graded work), and delete a whole submission's files.
it("lets staff open and delete a member's submission", async () => {
  const root = await show(true);
  expect(host.querySelector('h2')?.textContent).toBe('Mock exam');
  expect(host.textContent).toContain('4 KB');
  await click(button('Ava Chen'));
  expect(button('page 2.pdf')).toBeDefined();
  await click(button('page 1.pdf'));
  expect(viewer).toHaveBeenLastCalledWith(
    expect.objectContaining({ marking: true, of: { attemptId: 'at_1' } })
  );
  await click(button('Ben Ortiz'));
  await click(button('write-up.pdf'));
  expect(viewer).toHaveBeenLastCalledWith(
    expect.objectContaining({ marking: false, of: { handInId: 'as_lab' } })
  );
  await click(
    [...host.querySelectorAll('button')].filter(
      (b) => b.textContent === m.action_delete()
    )[1]
  );
  expect(confirm).toHaveBeenLastCalledWith(
    expect.objectContaining({
      body: m.submission_files_delete_body_one(),
      open: true,
      title: m.submission_files_delete_title({ member: 'Ben Ortiz' }),
    })
  );
  expect(confirm.mock.lastCall?.[0].danger).not.toBe(false);
  await click(host.querySelector('[data-confirm]') ?? undefined);
  expect(remove).toHaveBeenCalledWith(rows[1], expect.anything());
  act(() => root.unmount());
});

it('lets a member open their own submissions', async () => {
  const root = await show(false);
  expect(button(m.action_delete())).toBeUndefined();
  expect(host.textContent).not.toContain('Ava Chen');
  await click(button('Mock exam'));
  await click(button('page 1.pdf'));
  expect(viewer).toHaveBeenLastCalledWith(
    expect.objectContaining({ marking: false, of: { attemptId: 'at_1' } })
  );
  act(() => root.unmount());
});
