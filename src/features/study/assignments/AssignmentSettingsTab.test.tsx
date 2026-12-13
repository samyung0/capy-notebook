import { parseHTML } from 'linkedom';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Assignment } from '@/api/types';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const idle = () => ({ isPending: false, mutate: vi.fn() });
const publish = vi.fn();
const cancel = vi.fn();
vi.mock('@/api/hooks', () => ({
  useCancelAssignmentPublishing: () => ({ isPending: false, mutate: cancel }),
  useDeleteAssignment: idle,
  usePublishAssignment: () => ({ isPending: false, mutate: publish }),
  useRepublishAssignment: idle,
  useSetAssignmentClosed: idle,
  useUpdateAssignment: idle,
  useWorkspaceMembers: () => ({ data: [] }),
}));
// The details' fields themselves are the dialog's, tested there.
vi.mock('./assignmentFields', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./assignmentFields')>();
  const none = () => null;
  return {
    ...actual,
    AnswersSelect: none,
    AssignToField: none,
    AttemptsSelect: none,
    DateField: none,
    FilesField: none,
    GradesSelect: none,
    LatePenaltySelect: none,
    MarkingSelect: none,
    SubmissionSelect: none,
    SwitchRow: none,
    TimeLimitSelect: none,
  };
});
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock('./NoAnswersWarning', () => ({ NoAnswersWarning: () => null }));
// The viewer's storage is full (Epo 2026-12-01).
const blocked = vi.fn(() => true);
vi.mock('@/features/workspace/WorkspaceHealth', () => ({
  useStorageBlock: () => blocked,
}));

const { createRoot } = await import('react-dom/client');
const { AssignmentSettingsTab } = await import('./AssignmentSettingsTab');

const assignment = (manage: Partial<NonNullable<Assignment['manage']>>) =>
  ({
    attempts: 1,
    draft: false,
    files: [] as Assignment['files'],
    id: 'as1',
    kind: 'marked',
    manage: { quizId: 'qz1', quizTitle: 'Cells', ...manage },
    postedAt: '2026-11-01T09:00:00Z',
    workspaceId: 'ws1',
  }) as unknown as Assignment;

const host = document.createElement('div');
document.body.append(host);
let root: ReturnType<typeof createRoot>;
const show = (value: Assignment, onlineOnly?: boolean) => {
  root = createRoot(host);
  return act(async () =>
    root.render(
      <AssignmentSettingsTab assignment={value} onlineOnly={onlineOnly} />
    )
  );
};
afterEach(() => act(() => root.unmount()));

it('offers Republish with the quiz in place', async () => {
  await show(assignment({}));
  expect(host.textContent).toContain(m.assignment_republish());
});

it('explains why adding code to an upload quiz blocks republishing', async () => {
  await show({ ...assignment({}), allowUploads: true }, true);
  expect(host.textContent).toContain(m.assignment_coding_settings());
  const button = [...host.querySelectorAll('button')].find(
    (item) => item.textContent === m.assignment_republish()
  );
  expect(button?.disabled).toBe(true);
});

// Epo 2026-11-15: a graded quiz's draft publishes from its header.
it("keeps a task draft's Publish on Settings", async () => {
  await show({
    ...assignment({}),
    draft: true,
    kind: 'unmarked',
  } as Assignment);
  expect(host.textContent).toContain(m.assignment_publish());
});

// Epo 2026-11-14: a class's Assignment takes Points, and graded, Show grades;
// only one taking uploads (2026-11-21).
it('gives an Assignment taking uploads its Points and Show grades, one without neither', async () => {
  const unmarked = {
    ...assignment({ assignees: [], showGrades: 'automatic' }),
    allowUploads: true,
    kind: 'unmarked',
    points: 20,
  } as Assignment;
  const points = `[aria-label="${m.assignment_field_points()}"]`;
  await show(unmarked);
  expect(host.querySelector<HTMLInputElement>(points)?.value).toBe('20');
  expect(host.textContent).toContain(m.assignment_field_grades());
  act(() => root.unmount());
  await show({
    ...unmarked,
    allowUploads: false,
    points: undefined,
  } as Assignment);
  expect(host.querySelector(points)).toBeNull();
  expect(host.textContent).not.toContain(m.assignment_field_grades());
});

// Epo 2026-12-01: 30 days after its bill it is closed for good, R1.
it('drops Reopen once it is closed for good', async () => {
  const closed = {
    ...assignment({}),
    closed: true,
    closedAt: '2026-11-02T09:00:00Z',
  } as Assignment;
  await show(closed);
  expect(host.textContent).toContain(m.assignment_settings_reopen());
  act(() => root.unmount());
  await show({ ...closed, closedForGood: true });
  expect(host.textContent).not.toContain(m.assignment_settings_reopen());
});

// Epo 2026-12-01: its maker pays whoever publishes it, so the viewer's own
// full storage stops only their own draft; another's goes to the server.
it("stops Publish on the viewer's full storage only for their own draft", async () => {
  const draft = (billedToMe: boolean) =>
    ({
      ...assignment({ billedToMe }),
      draft: true,
      kind: 'unmarked',
    }) as Assignment;
  const press = () =>
    act(async () =>
      [...host.querySelectorAll('button')]
        .find((button) => button.textContent === m.assignment_publish())
        ?.dispatchEvent(new window.Event('click', { bubbles: true }))
    );
  await show(draft(true));
  await press();
  expect(blocked).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
  act(() => root.unmount());
  await show(draft(false));
  await press();
  expect(publish).toHaveBeenCalledTimes(1);
});

// Epo 2026-12-12: a draft publishing while its canvases are drawn shows its
// count beside its last edit, Publish held, and cancels from an icon button.
it('shows a publishing draft its canvas count and cancels it', async () => {
  await show({
    ...assignment({ publishing: { done: 2, total: 7 } }),
    draft: true,
    kind: 'unmarked',
  } as Assignment);
  expect(host.textContent).toContain(
    m.assignment_publishing_progress({ done: 2, total: 7 })
  );
  const button = (label: string) =>
    [...host.querySelectorAll('button')].find(
      (b) => b.textContent === label || b.getAttribute('aria-label') === label
    );
  expect(button(m.assignment_publish())?.hasAttribute('disabled')).toBe(true);
  await act(async () =>
    button(m.assignment_publishing_cancel())?.dispatchEvent(
      new window.Event('click', { bubbles: true })
    )
  );
  expect(cancel).toHaveBeenCalledTimes(1);
});

// Epo 2026-12-12: "Publishing status:" heads Settings, Draft or Published, and
// a draft whose queued publish stopped says why in the viewer's words.
it('shows its publishing status and why a publish stopped', async () => {
  await show(assignment({}));
  expect(host.textContent).toContain(
    `${m.assignment_publishing_status()}${m.assignment_published()}`
  );
  act(() => root.unmount());
  await show({
    ...assignment({
      publishError: {
        code: 'picture_refused',
        detail: 'the picture of question 3…',
        question: 3,
      },
    }),
    draft: true,
    kind: 'unmarked',
  } as Assignment);
  expect(host.textContent).toContain(m.assignment_draft());
  expect(host.textContent).toContain(
    m.assignment_publish_picture_refused({ question: 3 })
  );
});
