import { useMemo, useState } from 'react';
import { useStudyQuestions } from '@/api/hooks';
import type { StudyQuestion } from '@/api/types';
import { ErrorState } from '@/components/app/ErrorState';
import { FilterPopover } from '@/components/app/ListToolbar';
import { Accordion } from '@/components/ui/Accordion';
import { Button } from '@/components/ui/Button';
import { SkeletonList } from '@/components/ui/feedback';
import { ProgressBar } from '@/components/ui/ProgressBar';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { unexpectedErrorId } from '@/lib/errors';
import { useMediaQuery } from '@/lib/useMediaQuery';
import { questionsLabel } from './practiceText';
import { PracticeFrame, StudyTabs } from './studyPage';
import { PractiseDialog, QuestionRow } from './TopicQuestions';

export function AnalysisPage({ workspaceId }: { workspaceId: string }) {
  const { data, error, isPending, isError, refetch } = useStudyQuestions(
    workspaceId,
    { list: 'wrong' },
    undefined,
    { errorBoundary: false }
  );
  return (
    <PracticeFrame className="@container">
      <h1 className="t-page-title">{m.workspace_tab_study()}</h1>
      <StudyTabs staff={false} value="analysis" workspaceId={workspaceId} />
      {isPending ? (
        <SkeletonList className="mt-6" count={6} rowHeight={56} />
      ) : isError ? (
        <ErrorState
          className="h-auto py-20"
          errorId={unexpectedErrorId(error)}
          onRetry={() => void refetch()}
          title={m.topic_questions_load_failed()}
          variant="panel"
        />
      ) : data.questions.length ? (
        <MissedQuestions
          key={workspaceId}
          rows={data.questions}
          workspaceId={workspaceId}
        />
      ) : (
        <p className="mt-6 text-fg-muted">{m.analysis_empty()}</p>
      )}
    </PracticeFrame>
  );
}

const PAGE_SIZE = 20;

// The missed list gives a question its first topic so it counts only once.
const topicKey = (q: StudyQuestion) => q.topicId ?? 'others';

function byTopic(rows: StudyQuestion[], minimum: number) {
  const counts = new Map<string, { id: string; name: string; count: number }>();
  for (const q of rows) {
    const id = topicKey(q);
    const entry = counts.get(id);
    const count = q.misses >= minimum ? 1 : 0;
    if (entry) entry.count += count;
    else {
      const name =
        q.group === 'others' ? m.topic_other_files() : (q.topicName ?? '');
      counts.set(id, { count, id, name });
    }
  }
  return [...counts.values()].sort((a, b) => b.count - a.count);
}

function MissedQuestions({
  rows,
  workspaceId,
}: {
  rows: StudyQuestion[];
  workspaceId: string;
}) {
  const [minimum, setMinimum] = useState(1);
  const topics = useMemo(() => byTopic(rows, minimum), [rows, minimum]);
  const [picked, setPicked] = useState<string[]>([]);
  const phone = useMediaQuery('(max-width: 639px)');
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [practising, setPractising] = useState<number>();
  const total = topics.reduce((sum, t) => sum + t.count, 0);
  const selectedTopics = topics.filter((topic) => picked.includes(topic.id));
  // Changing the threshold can move a selected topic out of the top five.
  const visibleTopics = expanded
    ? topics
    : topics.filter((topic, i) => i < 5 || picked.includes(topic.id));
  const shown = rows.filter(
    (q) =>
      q.misses >= minimum &&
      (!selectedTopics.length || picked.includes(topicKey(q)))
  );
  const changeMinimum = (count: number) => {
    setMinimum(count);
    setLimit(PAGE_SIZE);
  };
  const available = shown.filter((q) => q.question);
  const title = m.member_frequently_wrong();
  const chart = (
    <div className="mt-2 flex flex-col">
      {visibleTopics.map(({ id, name, count }) => {
        const active = picked.includes(id);
        return (
          <button
            aria-pressed={active}
            className={cn(
              'flex cursor-pointer flex-col gap-1.5 rounded-button px-2.5 py-2 text-left text-sm outline-none hover:bg-surface-hover-bg focus-visible:ring-2 focus-visible:ring-action',
              active && 'bg-action-accent/10 text-tint-accent-1-fg'
            )}
            key={id}
            onClick={() => {
              setPicked(
                active ? picked.filter((k) => k !== id) : [...picked, id]
              );
              setLimit(PAGE_SIZE);
            }}
            type="button"
          >
            <span className="flex w-full justify-between gap-3 font-semibold">
              <span className="truncate">{name}</span>
              {count}
            </span>
            <ProgressBar
              className="w-full"
              tone="accent"
              value={total ? (100 * count) / total : 0}
            />
          </button>
        );
      })}
      <div className="flex items-center justify-between">
        {topics.length > visibleTopics.length && (
          <Button onClick={() => setExpanded(true)} size="sm" variant="outline">
            {m.list_load_more()}
          </Button>
        )}
        {selectedTopics.length > 0 && (
          <Button
            onClick={() => {
              setPicked([]);
              setLimit(PAGE_SIZE);
            }}
            size="sm"
            variant="outline"
          >
            {m.workspaces_filter_reset()}
          </Button>
        )}
      </div>
    </div>
  );
  return (
    <div
      className={cn(
        'mt-4 grid gap-4 sm:mt-6 sm:gap-6',
        topics.length > 1
          ? '@[800px]:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] @[800px]:gap-12'
          : 'max-w-4xl'
      )}
    >
      {topics.length > 1 && (
        <aside className="@[800px]:col-start-2 @[800px]:row-start-1 min-w-0">
          {phone ? (
            <div className="rounded-button border border-line px-2 py-1">
              <Accordion
                className="mx-0 w-full px-1 font-semibold text-sm"
                label={
                  <span className="truncate">
                    {selectedTopics.length
                      ? selectedTopics.map((t) => t.name).join(', ')
                      : m.analysis_by_topic()}
                  </span>
                }
                onToggle={() => setOpen(!open)}
                open={open}
              >
                {chart}
              </Accordion>
            </div>
          ) : (
            <>
              <h2 className="t-subtitle font-bold">{m.analysis_by_topic()}</h2>
              {chart}
            </>
          )}
        </aside>
      )}
      <section className="@[800px]:col-start-1 @[800px]:row-start-1 min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className="t-subtitle font-bold">{title}</h2>
          <span className="t-meta text-fg-muted">
            {questionsLabel(shown.length)}
          </span>
          <div className="flex items-center gap-3">
            {minimum > 1 && (
              <span
                aria-hidden
                className="t-meta text-tint-accent-1-fg sm:hidden"
              >
                ≥ {minimum}
              </span>
            )}
            <FilterPopover
              filters={[
                {
                  defaultValue: '1',
                  key: 'misses',
                  label: m.analysis_times_wrong(),
                  onToggle: (value) => changeMinimum(Number(value)),
                  options: [1, 2, 3, 4, 5].map((count) => ({
                    label:
                      count === 1
                        ? m.analysis_wrong_once()
                        : m.analysis_wrong_min({ count }),
                    value: String(count),
                  })),
                  selected: [String(minimum)],
                },
              ]}
              onResetFilters={() => changeMinimum(1)}
            />
          </div>
        </div>
        {shown.length === 0 && (
          <p className="mt-6 text-fg-muted">{m.common_no_matches()}</p>
        )}
        <ul className="mt-2 border-divider border-t">
          {shown.slice(0, limit).map((q) => (
            <QuestionRow
              key={`${q.materialId}/${q.questionId}`}
              onOpen={
                q.question
                  ? () => setPractising(available.indexOf(q))
                  : undefined
              }
              q={q}
              showTopic
            />
          ))}
        </ul>
        {shown.length > limit && (
          <Button
            className="mt-4"
            onClick={() => setLimit(limit + PAGE_SIZE)}
            variant="outline"
          >
            {m.list_load_more()}
          </Button>
        )}
        {practising !== undefined && (
          <PractiseDialog
            items={available}
            onClose={() => setPractising(undefined)}
            start={practising}
            title={title}
            workspaceId={workspaceId}
          />
        )}
      </section>
    </div>
  );
}
