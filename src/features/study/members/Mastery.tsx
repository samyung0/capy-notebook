import { useNavigate } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import type { MemberProgress, SummaryTopic } from '@/api/types';
import { ListTable, Td, Th } from '@/components/app/ListTable';
import type { ColumnSort } from '@/components/app/SortHeader';
import { Accordion } from '@/components/ui/Accordion';
import { SimpleDialog } from '@/components/ui/Dialog';
import { TableContainer } from '@/components/ui/shadcn-table/TableContainer';
import {
  FullPrompt,
  PromptSummary,
  previewOf,
} from '@/features/questions/QuestionPrompt';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import { percentText } from '../assignments/assignmentText';
import { studyLink } from '../studyRoutes';
import { topicLabelName } from '../topicLabels';
import { MemberName } from './MemberName';
import {
  type ClassTopic,
  levels,
  type MembersSort,
  topicKey,
  topicName,
} from './membersRows';

type Level = SummaryTopic['label'];
const colors: Record<Level, { bar: string; tile: string }> = {
  attempted: {
    bar: 'bg-slate-400/80',
    tile: 'bg-slate-400/20 text-fg-secondary',
  },
  familiar: {
    bar: 'bg-action-accent/55',
    tile: 'bg-action-accent/10 text-tint-accent-1-fg',
  },
  mastered: { bar: 'bg-solid-mastered', tile: 'bg-solid-mastered/35 text-fg' },
  needs_practice: {
    bar: 'bg-orange-400',
    tile: 'bg-orange-400/20 text-tint-warning-fg',
  },
  not_started: { bar: 'bg-fg-muted/20', tile: 'bg-fg/4 text-fg-muted' },
  proficient: {
    bar: 'bg-teal-500/65',
    tile: 'bg-teal-500/15 text-tint-success-fg',
  },
};

export function LevelStrip({ labels }: { labels: Level[] }) {
  // Keep individual marks for small classes and merge runs for large ones.
  const groups =
    labels.length > 36
      ? levels
          .map((label) => ({
            count: labels.filter((l) => l === label).length,
            label,
          }))
          .filter((g) => g.count)
      : labels.map((label) => ({ count: 1, label }));
  return (
    <span className="flex h-1.5 w-full gap-0.5">
      {groups.map(({ label, count }, i) => (
        <span
          className={cn('rounded-[2px]', colors[label].bar)}
          key={`${label}-${i}`}
          style={{ flex: count }}
          title={`${topicLabelName(label)} · ${count}`}
        />
      ))}
    </span>
  );
}

export function Legend() {
  return (
    <div className="mt-4 flex flex-wrap gap-x-3 gap-y-1.5 text-fg-muted text-xs">
      {levels.map((level) => (
        <span className="inline-flex items-center gap-1.5" key={level}>
          <span className={cn('size-2.5 rounded-[3px]', colors[level].bar)} />
          {topicLabelName(level)}
        </span>
      ))}
    </div>
  );
}

export function Missed({
  questions,
  members,
  group,
}: {
  questions: ClassTopic['topic']['missed'];
  group?: boolean;
  members: MemberProgress[];
}) {
  const [open, setOpen] = useState<number>();
  return (
    <div className="min-w-0">
      <h3 className="font-bold">
        {group ? m.members_group_missed() : m.members_missed()}
      </h3>
      {group && !!questions?.length && (
        <p className="mt-1 text-fg-muted text-xs">
          {m.members_group_missed_hint()}
        </p>
      )}
      {questions?.length ? (
        questions.map((q, i) => {
          const question = previewOf(q);
          return (
            <div className="border-divider border-b py-1" key={q.text + i}>
              <Accordion
                className="mx-0 w-full items-start px-0 py-2 [&>svg]:order-last [&>svg]:mt-0.5"
                label={
                  <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <span className="t-meta flex items-baseline gap-2 text-fg-muted">
                      {q.number && (
                        <span className="font-semibold">Q{q.number}</span>
                      )}
                      <span className="min-w-0 flex-1 truncate">
                        {q.materialTitle}
                        {question &&
                          question.parts.length > 1 &&
                          ' · ' +
                            m.prompt_parts({ count: question.parts.length })}
                      </span>
                      <span className="shrink-0">
                        {m.members_miss_count({
                          count: q.missedBy.length,
                          total: q.asked,
                        })}
                      </span>
                    </span>
                    {open === i && question ? (
                      <span className="sr-only">{q.text}</span>
                    ) : (
                      <PromptSummary
                        fallback={q.text}
                        inline
                        question={question}
                      />
                    )}
                  </span>
                }
                onToggle={() => setOpen(open === i ? undefined : i)}
                open={open === i}
              >
                {open === i && question && <FullPrompt question={question} />}
                <div className="wrap-anywhere mb-1 rounded-lg bg-surface frosted:bg-(--frost-fill) p-3 font-semibold">
                  {members
                    .filter((member) => q.missedBy.includes(member.userId))
                    .map((member) => member.name)
                    .join(', ')}
                </div>
              </Accordion>
            </div>
          );
        })
      ) : (
        <p className="mt-2 text-fg-muted">{m.members_no_misses()}</p>
      )}
    </div>
  );
}

function needCount(count: number) {
  return count === 1
    ? m.members_count_needs_practice_one()
    : m.members_count_needs_practice({ count });
}

export type ClassView = {
  members: MemberProgress[];
  topics: ClassTopic[];
  workspaceId: string;
  onOpen: (member: MemberProgress) => void;
};

export function Mastery({
  members,
  topics,
  workspaceId,
  onOpen,
  sorting,
  focus,
}: ClassView & { sorting: ColumnSort<MembersSort>; focus?: string }) {
  const navigate = useNavigate();
  const [practiceTopic, setPracticeTopic] = useState<string>();
  const selected = topics.find((c) => topicKey(c.topic) === practiceTopic);
  const questions = (topic: string, member: string) =>
    navigate(
      studyLink(workspaceId, 'topics', { fromMastery: true, member, topic })
    );
  const target = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus)
      target.current?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [focus]);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-1">
        <h2 className="font-bold text-lg">{m.members_mastery_title()}</h2>
        <span className="t-meta text-fg-muted">{m.members_ratio()}</span>
      </div>
      {topics.length ? (
        <>
          <div className="mb-3">
            <Legend />
          </div>
          <TableContainer>
            <ListTable
              aria-label={m.members_mastery_title()}
              tableId="classMastery"
            >
              <thead>
                <tr>
                  <Th sort={{ sorting, value: 'name' }}>
                    {m.members_col_member()}
                  </Th>
                  {topics.map((c) => {
                    const key = topicKey(c.topic);
                    return (
                      <Th
                        below={
                          <button
                            aria-haspopup={
                              c.counts.needs_practice ? 'dialog' : undefined
                            }
                            aria-label={[
                              topicName(c.topic),
                              needCount(c.counts.needs_practice),
                              m.members_details(),
                            ].join(' · ')}
                            className={cn(
                              'mt-1 block w-full truncate rounded-md py-0.5 text-xs enabled:cursor-pointer enabled:hover:bg-fg/5 disabled:cursor-default',
                              key === focus &&
                                'bg-action-accent/10 text-tint-accent-1-fg'
                            )}
                            disabled={!c.counts.needs_practice}
                            onClick={() => setPracticeTopic(key)}
                            ref={key === focus ? target : undefined}
                            title={topicName(c.topic)}
                            type="button"
                          >
                            {needCount(c.counts.needs_practice)}
                          </button>
                        }
                        className="min-w-32 max-w-44 px-1 text-center group-data-sized/table:min-w-0 [&>button]:gap-1.5"
                        key={key}
                        sort={{ sorting, value: `topic:${key}` }}
                      >
                        {topicName(c.topic)}
                      </Th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {members.map((member) => (
                  <tr key={member.userId}>
                    <Td className="min-w-32 max-w-44 py-2 group-data-sized/table:min-w-0">
                      <MemberName
                        member={member}
                        onOpen={() => onOpen(member)}
                        small
                      />
                    </Td>
                    {topics.map((c) => {
                      const t = c.byMember.get(member.userId);
                      const label = t?.label ?? 'not_started';
                      const key = topicKey(c.topic);
                      const score = t?.asked ? `${t.right} / ${t.asked}` : '–';
                      const title = [
                        member.name,
                        topicName(c.topic),
                        topicLabelName(label),
                        score,
                      ].join(' · ');
                      return (
                        <Td className="border-b-0 px-0.75 py-0.75" key={key}>
                          <button
                            aria-label={title}
                            className={cn(
                              'block h-8 w-full cursor-pointer truncate rounded-md text-center font-semibold text-[13px] ring-inset hover:ring-1 hover:ring-fg-muted',
                              colors[label].tile
                            )}
                            onClick={() => questions(key, member.userId)}
                            title={title}
                            type="button"
                          >
                            {score}
                          </button>
                        </Td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </ListTable>
          </TableContainer>
          {selected && (
            <SimpleDialog
              onClose={() => setPracticeTopic(undefined)}
              open
              title={topicName(selected.topic)}
              width={640}
            >
              <div className="space-y-5 text-sm">
                <div>
                  <div className="flex items-baseline gap-2 border-divider border-b pb-2 text-fg-muted text-xs">
                    <h3 className="flex-1 font-bold text-fg text-sm">
                      {needCount(selected.counts.needs_practice)}
                    </h3>
                    <span className="w-18 text-right">
                      {m.members_attempted()}
                    </span>
                    <span className="w-16 text-right sm:w-36">
                      {m.members_accuracy()}
                    </span>
                  </div>
                  <ul className="max-h-[40dvh] divide-y divide-divider overflow-auto">
                    {members.map((member) => {
                      const result = selected.byMember.get(member.userId);
                      if (result?.label !== 'needs_practice') return null;
                      const { asked, right, partial, wrong, attempts } = result;
                      const accuracy = percentText(right / asked);
                      const detail = [
                        m.summary_right({ asked, right }),
                        partial > 0 && m.result_partial({ count: partial }),
                        m.result_wrong({ count: wrong }),
                        attempts && m.todo_attempts({ count: attempts }),
                      ]
                        .filter(Boolean)
                        .join(' · ');
                      return (
                        <li key={member.userId}>
                          <button
                            className="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-button py-2 text-left hover:bg-fg/5 focus-visible:outline-offset-[-2px]"
                            onClick={() =>
                              questions(topicKey(selected.topic), member.userId)
                            }
                            title={detail}
                            type="button"
                          >
                            <span className="min-w-0 flex-1">
                              <MemberName member={member} small />
                            </span>
                            <span className="w-18 text-right">
                              <span className="sr-only">
                                {m.members_attempted()}{' '}
                              </span>
                              {asked}
                            </span>
                            <span className="flex w-16 items-center justify-end gap-3 font-semibold sm:w-36">
                              <span
                                aria-hidden
                                className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-fg/10 sm:block"
                              >
                                <span
                                  className="block h-full rounded-full bg-action-accent/70"
                                  style={{ width: accuracy }}
                                />
                              </span>
                              <span className="w-11 text-right">
                                <span className="sr-only">
                                  {m.members_accuracy()}{' '}
                                </span>
                                {accuracy}
                              </span>
                            </span>
                            <span className="sr-only">{detail}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="mt-2 text-fg-muted text-xs">
                    {m.members_accuracy_hint()}
                  </p>
                </div>
                <Missed
                  group
                  members={members}
                  questions={selected.topic.practiceMissed}
                />
              </div>
            </SimpleDialog>
          )}
        </>
      ) : (
        <p className="t-meta text-fg-muted">{m.members_no_topics()}</p>
      )}
    </>
  );
}
