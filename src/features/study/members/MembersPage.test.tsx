import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import type {
  MemberProfile,
  MemberProgress,
  MembersProgress,
  SummaryTopic,
} from '@/api/types';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const navigate = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  profile: undefined as MemberProfile | undefined,
  profileError: null as unknown,
  progress: undefined as MembersProgress | undefined,
}));
vi.mock('@tanstack/react-router', () => ({
  Navigate: () => null,
  useNavigate: () => navigate,
}));
vi.mock('@/api/hooks', () => ({
  useMemberProfile: () => ({
    data: state.profile,
    error: state.profileError,
    isError: !!state.profileError,
    isPending: false,
    refetch: vi.fn(),
  }),
  useMembersProgress: () => ({
    data: state.progress,
    error: null,
    isError: false,
    isPending: false,
    refetch: vi.fn(),
  }),
  useWorkspace: () => ({
    data: { id: 'ws', kind: 'class', name: 'Biology 101', role: 'owner' },
  }),
}));
// Manage's own page: its test is MembersRoster.test.tsx.
vi.mock('./MembersRoster', () => ({
  MembersRoster: () => <div data-roster />,
}));
vi.mock('@/features/workspace/WorkspaceHealth', () => ({
  useStorageBlock: () => () => false,
}));
vi.mock('../assignments/LazyNewAssignmentDialog', () => ({
  GradedQuizDialog: (props: object) => {
    dialog(props);
    return <div data-new-assignment />;
  },
}));
// Keep the practice group in the test DOM instead of a portal.
const pass = ({ children }: { children?: ReactNode }) => children;
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({ children }: { children: ReactNode }) => (
    <div role="dialog">{children}</div>
  ),
}));
vi.mock('@/components/ui/Tooltip', () => ({
  Tooltip: pass,
  TooltipContent: pass,
  TooltipTrigger: ({
    children,
    onClick,
  }: {
    children?: ReactNode;
    onClick?: (event: React.MouseEvent) => void;
  }) => (
    <button onClick={onClick} type="button">
      {children}
    </button>
  ),
}));

const { createRoot } = await import('react-dom/client');
const { MembersMarks, MembersPage } = await import('./MembersPage');

const topic = (
  label: SummaryTopic['label'],
  right: number,
  asked: number
): SummaryTopic => ({
  asked,
  group: 'topic',
  label,
  name: 'Osmosis',
  partial: 0,
  right,
  topicId: 't1',
  unattempted: 0,
  wrong: asked - right,
});

const member = (
  userId: string,
  name: string,
  extra: Partial<MemberProgress> = {}
): MemberProgress => ({
  assigned: 4,
  done: 3,
  missing: 0,
  name,
  overall: 0.8,
  practiceWeek: 0,
  questionAttempts: 14,
  questionsAttempted: 10,
  topics: [topic('familiar', 7, 10)],
  userId,
  ...extra,
});

const host = document.createElement('div');
document.body.append(host);
const workspace = {
  id: 'ws',
  kind: 'class',
  name: 'Biology 101',
  role: 'owner',
} as never;
/** Study's marks for a class's staff (Epo 2026-11-13). */
const show = async ({
  member,
  section,
  tab = 'overview',
}: {
  member?: string;
  section?: 'practice';
  tab?: 'overview' | 'topics' | 'details';
} = {}) => {
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MembersMarks
        header={<h1>Study</h1>}
        member={member}
        section={section}
        tab={tab}
        workspace={workspace}
      />
    )
  );
  return root;
};
const press = (element?: Element | null) =>
  act(async () => {
    element?.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
const button = (label: string) =>
  [...host.querySelectorAll('button')].find((b) => b.textContent === label);

beforeEach(() => {
  navigate.mockReset();
  dialog.mockReset();
  state.profileError = null;
  state.progress = {
    members: [
      member('ann', 'Ann', {
        missing: 2,
        practiceWeek: 12,
        topics: [{ ...topic('needs_practice', 2, 6), attempts: 9 }],
      }),
      member('ben', 'Ben'),
    ],
    topics: [
      {
        group: 'topic',
        name: 'Osmosis',
        practiceMissed: [
          { asked: 1, missedBy: ['ann'], text: 'Which way does water move?' },
        ],
        questions: 10,
        topicId: 't1',
      },
    ],
  };
});

it('shows the mastery legend before the whole class table', async () => {
  const root = await show();
  expect(host.querySelectorAll('tbody tr')).toHaveLength(2);
  expect(
    host.querySelector('table')?.parentElement?.previousElementSibling
      ?.textContent
  ).toContain(m.topic_label_needs_practice());
  expect(host.textContent).toContain(m.practice_questions({ count: 12 }));
  expect(host.textContent).toContain(m.members_missing({ count: 2 }));
  await act(async () => root.unmount());
});

it('opens only the topic’s practice group and links each row to its questions', async () => {
  const root = await show({ tab: 'topics' });
  await press(button(m.members_count_needs_practice_one()));
  const dialog = host.querySelector('[role="dialog"]');
  expect(dialog?.querySelectorAll('li')).toHaveLength(1);
  const student = dialog?.querySelector('li button');
  expect(student?.textContent).toContain('Ann');
  expect(student?.textContent).toContain(m.members_attempted() + ' 6');
  expect(student?.textContent).toContain('33%');
  expect(dialog?.textContent).toContain(
    m.summary_right({ asked: 6, right: 2 })
  );
  expect(student?.getAttribute('title')).toContain(
    m.todo_attempts({ count: 9 })
  );
  expect(dialog?.textContent).toContain('Which way does water move?');
  await press(student);
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      search: { fromMastery: true, member: 'ann', topic: 't1' },
    })
  );
  await act(async () => root.unmount());
});

it('links a score directly to the member’s topic questions', async () => {
  const root = await show({ tab: 'topics' });
  await press(button('2 / 6'));

  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      search: { fromMastery: true, member: 'ann', topic: 't1' },
    })
  );
  await act(async () => root.unmount());
});

it('shows distinct questions and all attempts separately from weekly practice', async () => {
  const root = await show({ section: 'practice', tab: 'details' });
  const stats = Array.from(host.querySelectorAll('dt'), (dt) => [
    dt.textContent,
    dt.nextElementSibling?.textContent,
  ]);
  expect(stats).toContainEqual([m.members_distinct_questions(), '10']);
  expect(stats).toContainEqual([m.members_total_attempts(), '14']);
  await act(async () => root.unmount());
});

it('opens the same topic in Mastery from Details', async () => {
  const root = await show({ tab: 'details' });
  expect(host.textContent).toContain(m.members_of({ count: 1, total: 2 }));
  await press(button(m.members_view_mastery()));
  expect(navigate).toHaveBeenCalledWith(
    expect.objectContaining({
      params: { tab: 'topics', workspaceId: 'ws' },
      search: { topic: 't1' },
    })
  );
  await act(async () => root.unmount());
});

// Epo 2026-11-13: the marks moved to Study; Members is the people alone.
it("gives a class's staff the people alone on Members", async () => {
  const root = createRoot(host);
  await act(async () => root.render(<MembersPage workspaceId="ws" />));
  expect(host.querySelector('[data-roster]')).not.toBeNull();
  expect(host.querySelector('[role="tab"]')).toBeNull();
  act(() => root.unmount());
});

it("opens a member's profile from their row", async () => {
  const root = await show();
  const ann = host.querySelector('tbody tr');
  await press(ann);
  expect(navigate).toHaveBeenLastCalledWith({
    params: { tab: 'summary', workspaceId: 'ws' },
    search: { member: 'ann' },
    to: '/workspaces/$workspaceId/study/$tab',
  });
  await act(async () => root.unmount());
});

const profile = (): MemberProfile => ({
  activity: [],
  assigned: 0,
  assignments: [],
  done: 0,
  joinedAt: '2026-09-02T10:00:00Z',
  missed: [],
  missing: 0,
  name: 'Ann',
  topics: [
    topic('needs_practice', 1, 4),
    { ...topic('mastered', 9, 10), topicId: 't2' },
  ],
  userId: 'ann',
});

it('assigns practice to the member alone, on their weakest topic', async () => {
  state.profile = profile();
  const root = await show({ member: 'ann' });
  await press(button(m.member_assign_quiz()));
  expect(host.querySelector('[data-new-assignment]')).not.toBeNull();
  expect(dialog).toHaveBeenLastCalledWith(
    expect.objectContaining({
      presetAssignee: 'ann',
      presetTopicId: 't1',
      workspaceId: 'ws',
    })
  );
  await act(async () => root.unmount());
});

it('says a removed member is not found, with nothing to retry', async () => {
  state.profileError = new ApiError(404, 'Not Found');
  const root = await show({ member: 'gone' });
  expect(host.textContent).toContain(m.member_profile_not_found());
  expect(button(m.error_action_retry())).toBeUndefined();
  await act(async () => root.unmount());
});
