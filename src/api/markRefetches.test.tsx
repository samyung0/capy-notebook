import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from '@tanstack/react-query';
import { parseHTML } from 'linkedom';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale } from '@/i18n';
import { api, qk } from './client';
import type { AssignmentAttempt, AssignmentReport } from './types';

vi.mock('./auth', () => ({ authHeaders: async () => ({}), USE_MSW: false }));

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis, { document, IS_REACT_ACT_ENVIRONMENT: true, window });
const { createRoot } = await import('react-dom/client');
const {
  useAssignment,
  useAssignmentAttempt,
  useAssignmentReport,
  useMarkAssignmentAnswer,
  useMembersProgress,
} = await import('./hooks');

afterEach(() => vi.restoreAllMocks());

const attempt = (awarded: number) =>
  ({ id: 'at_1', mark: awarded }) as unknown as AssignmentAttempt;
const report = (awarded: number) =>
  ({
    answers: [
      {
        aiAwarded: 0,
        aiMarked: false,
        attemptId: 'at_1',
        awarded,
        questionId: 'q_1',
        waiting: awarded === 0,
      },
    ],
    members: [],
    questions: [],
  }) as unknown as AssignmentReport;

// Epo 2026-12-01: a saved mark is its POST, then one read each of what it
// moves (the report, the assignment's counts, the members' overall marks).
// The attempt is the POST's answer; To do and the class's lists follow the
// stream's `todo` event; the rest of study is read when next shown.
it('reads what a saved mark moves once each', async () => {
  const qc = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  let marked = false;
  const reads: string[] = [];
  vi.spyOn(api, 'get').mockImplementation(async (path: string) => {
    reads.push(path);
    if (path.endsWith('/report')) return report(marked ? 2 : 0);
    if (path.startsWith('/assignment-attempts/')) return attempt(0);
    if (path.endsWith('/study/members')) return { members: [], topics: [] };
    return { id: 'as_1' };
  });
  vi.spyOn(api, 'post').mockImplementation(async () => {
    marked = true;
    return attempt(2);
  });
  const others = [qk.todo, qk.materials('ws_1')].map((queryKey) =>
    new QueryObserver(qc, {
      queryFn: () => {
        reads.push(String(queryKey));
        return [];
      },
      queryKey,
    }).subscribe(() => undefined)
  );
  let mark: ReturnType<typeof useMarkAssignmentAnswer>['mutateAsync'] =
    async () => attempt(0);
  function Probe() {
    useAssignmentReport('as_1');
    useAssignmentAttempt('at_1');
    useAssignment('as_1');
    useMembersProgress('ws_1');
    mark = useMarkAssignmentAnswer('ws_1', 'as_1').mutateAsync;
    return null;
  }
  const root = createRoot(document.getElementById('root') as never);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>
      )
    );
    await act(() => vi.waitFor(() => expect(reads).toHaveLength(6)));
    reads.length = 0;
    qc.setQueryData(qk.studyTopics('ws_1'), []);
    await act(async () => {
      await mark({
        attemptId: 'at_1',
        mark: { awarded: 2, questionId: 'q_1' } as never,
      });
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(reads.sort()).toEqual([
      '/assignments/as_1',
      '/assignments/as_1/report',
      '/workspaces/ws_1/study/members',
    ]);
    expect(qc.getQueryData(qk.assignmentAttempt('at_1'))).toEqual(attempt(2));
    expect(qc.getQueryState(qk.studyTopics('ws_1'))?.isInvalidated).toBe(true);
  } finally {
    await act(async () => root.unmount());
    for (const stop of others) stop();
    qc.clear();
  }
});
