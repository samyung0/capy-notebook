import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { StudyQuestion, SummaryTopic } from '@/api/types';
import type { FilterSection } from '@/components/app/ListToolbar';
import { getLocale, m } from '@/i18n';

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });

const state = vi.hoisted(() => ({
  questions: [] as StudyQuestion[],
}));
const topic: SummaryTopic = {
  asked: 3,
  group: 'topic',
  label: 'needs_practice',
  name: 'Osmosis',
  partial: 1,
  right: 1,
  topicId: 't1',
  unattempted: 1,
  wrong: 1,
};
vi.mock('@/lib/useMediaQuery', () => ({ useMediaQuery: () => false }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }));
const kept = {
  answers: { p: 'osmosis' },
  at: '2026-11-20T10:00:00Z',
  question: { id: 'q3', labels: {}, layout: 'stack', parts: [], stem: [] },
};
vi.mock('@tanstack/react-query', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useQueryClient: () => ({}),
}));
vi.mock('@/api/hooks', () => ({
  invalidateStudy: vi.fn(),
  useMemberAnswer: () => ({ data: kept, isError: false, isPending: false }),
  useMemberProfile: () => ({
    data: { name: 'Cara Moss', topics: [topic] },
  }),
  useStudyQuestions: () => ({
    data: { questions: state.questions },
    isError: false,
    isPending: false,
  }),
  useStudyTopics: () => ({ data: { topics: [topic] } }),
}));
// In place of the portal and the runner: the dialog's title and the item.
vi.mock('@/components/ui/Dialog', () => ({
  SimpleDialog: ({
    children,
    title,
  }: {
    children: ReactNode;
    title: ReactNode;
  }) => (
    <div data-dialog>
      {title}
      {children}
    </div>
  ),
}));
vi.mock('@/components/app/ListToolbar', () => ({
  FilterPopover: ({
    filters: [filter],
    onResetFilters,
  }: {
    filters: FilterSection[];
    onResetFilters: () => void;
  }) => (
    <div data-filter>
      {filter.options.map(({ value, label }) => (
        <button
          key={value}
          onClick={() => filter.onToggle(value)}
          type="button"
        >
          {label}
        </button>
      ))}
      <button onClick={onResetFilters} type="button">
        {m.workspaces_filter_reset()}
      </button>
    </div>
  ),
  ListToolbar: () => null,
  toggleValue: vi.fn(),
}));
// The member's answer as their graded quiz result shows it: the list layout.
vi.mock('@/features/quizzes/QuestionRunner', () => ({
  QuestionRunner: ({
    layout,
    question,
  }: {
    layout?: string;
    question: { id: string };
  }) => <div data-layout={layout} data-runner={question.id} />,
}));
vi.mock('../ReviewQuestion', () => ({
  CheckedQuestion: () => null,
  QuestionItem: ({ item }: { item: { itemId: string } }) => (
    <div data-item={item.itemId} />
  ),
}));

const { createRoot } = await import('react-dom/client');
const { TopicQuestionsPage } = await import('./TopicQuestions');

const question = (
  questionId: string,
  result: StudyQuestion['result'],
  misses = 0
): StudyQuestion => ({
  group: 'topic',
  materialId: 'qz',
  materialTitle: 'Osmosis check',
  misses,
  question: {
    id: questionId,
    labels: 'letters',
    layout: 'paper',
    parts: [
      {
        answer: { type: 'short' },
        blocks: [{ text: 'Explain your reasoning.', type: 'text' }],
        id: 'p',
        marks: 1,
      },
    ],
    stem: [{ text: `Question ${questionId}`, type: 'text' }],
  },
  questionId,
  result,
  text: `Question ${questionId}`,
  topicId: 't1',
  topicName: 'Osmosis',
  ...(result === 'unattempted' ? {} : { at: '2026-11-20T10:00:00Z' }),
});

const host = document.createElement('div');
document.body.append(host);
const show = async (memberId: string) => {
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <TopicQuestionsPage memberId={memberId} topic="t1" workspaceId="ws" />
    )
  );
  return root;
};
const rowTexts = () =>
  [...host.querySelectorAll('li')].map(
    (li) => li.querySelector('.line-clamp-2')?.textContent
  );

beforeEach(() => {
  state.questions = [
    question('q1', 'right'),
    question('q2', 'unattempted'),
    question('q3', 'wrong', 2),
    question('q4', 'partial', 1),
  ];
});

it("opens a member's answered question for staff with their latest answer", async () => {
  // A restricted row has no preview or practice payload.
  state.questions = state.questions.map(({ question: _, ...q }) => q);
  const root = await show('u1');
  expect(host.textContent).toContain('Cara Moss');
  expect(host.querySelectorAll('li').length).toBe(4);
  // The three answered rows open; the one not tried has nothing to show.
  const rows = host.querySelectorAll<HTMLButtonElement>('li button');
  expect(rows.length).toBe(3);
  await act(async () => rows[0].click());
  const runner = host.querySelector('[data-runner]');
  expect(runner?.getAttribute('data-runner')).toBe('q3');
  expect(runner?.getAttribute('data-layout')).toBe('list');
  expect(host.querySelector('[data-dialog]')?.textContent).toContain(
    m.topic_questions_open_quiz({ title: 'Osmosis check' })
  );
  act(() => root.unmount());
});

it('renders a long missed list in batches and scopes repeat misses to selected topics', async () => {
  const { AnalysisPage } = await import('./AnalysisPage');
  state.questions = Array.from({ length: 25 }, (_, i) => ({
    ...question(String(i), 'wrong', i % 10 === 0 ? 3 : 1),
    topicId: i < 10 ? 't1' : 't2',
    topicName: i < 10 ? 'Osmosis' : 'Diffusion',
  }));
  const root = createRoot(host);
  await act(async () => root.render(<AnalysisPage workspaceId="ws" />));
  expect(rowTexts()).toHaveLength(20);
  const more = [...host.querySelectorAll('button')].find(
    (b) => b.textContent === m.list_load_more()
  );
  await act(async () => more?.click());
  expect(rowTexts()).toHaveLength(25);
  const topicButton = [
    ...host.querySelectorAll<HTMLButtonElement>('aside button'),
  ].find((b) => b.textContent?.includes('Osmosis'));
  await act(async () => topicButton?.click());
  expect(rowTexts()).toHaveLength(10);
  const filter = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('[data-filter] button')].find(
      (b) => b.textContent === label
    );
  await act(async () => filter(m.analysis_wrong_min({ count: 3 }))?.click());
  expect(rowTexts()).toEqual(['Question 0']);
  const preview = host.querySelector<HTMLButtonElement>(
    'li button[aria-expanded]'
  );
  await act(async () => preview?.click());
  expect(host.querySelector('li')?.textContent).toContain(
    'Explain your reasoning.'
  );
  expect(host.querySelector('[data-item]')).toBeNull();
  await act(async () =>
    host.querySelector<HTMLButtonElement>('li button')?.click()
  );
  expect(host.querySelector('[data-item]')?.getAttribute('data-item')).toBe(
    '0'
  );
  await act(async () => filter(m.workspaces_filter_reset())?.click());
  expect(rowTexts()).toHaveLength(10);
  act(() => root.unmount());
});
